package cloud.carenoteai.detect.realtime

import cloud.carenoteai.detect.outbox.EventScheduler
import cloud.carenoteai.detect.storage.DeviceCredentials
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * 감지 폰의 WebSocket 연결(명세 06장 5, 이슈 #122 할 일 1·2·4·7번). 주소는 `wss://<도메인>/api/v1/realtime`입니다.
 * - 열리면 첫 메시지로 `AUTH`(기기 토큰)를 보냅니다. 토큰은 주소에 넣지 않습니다.
 * - `PING`에는 `PONG`으로 답하고, `INCIDENT_MODE_START`/`STOP`, `RECHECK_REQUEST`는 [IncidentMode]에 넘깁니다.
 * - 서버에서 무엇이든 받으면 사건 모드의 "닿지 않은 시간"을 다시 잽니다.
 * - 끊기거나 열지 못하면 [ReconnectBackoff] 간격(1초 → … 60초, ±30%)으로 다시 엽니다. `AUTH`가 통과하면 실패 횟수를 지웁니다.
 * - `AUTH`가 통과하면 [onAuthenticated]를 부릅니다. 부른 쪽은 상태 조회로 놓친 지시를 받아 옵니다.
 * - [reconnectNow]는 FCM `CHECK_STATE`를 받았을 때 부릅니다. 연결이 없으면 기다리지 않고 바로 엽니다.
 * 연결 관리는 [scheduler]의 한 스레드에서 돕니다. 토큰·좌표·메시지 본문은 로그에 남기지 않습니다.
 */
class RealtimeClient(
    private val credentials: () -> DeviceCredentials?,
    private val incidentMode: IncidentMode,
    private val clock: () -> Long,
    private val scheduler: EventScheduler,
    private val random: () -> Double,
    private val listener: Listener,
    /** 영상 송출 지시를 넘길 곳(#185). 없으면 `STREAM_START`·`STREAM_STOP`을 버립니다. */
    private val stream: LiveStream? = null,
) {
    interface Listener {
        /** 연결 여부가 바뀜(`AUTH`가 통과하면 참, 끊기면 거짓). heartbeat `isWsConnected`와 `DT-050`이 씁니다. */
        fun onConnectionChanged(isConnected: Boolean)

        /** `AUTH`가 통과함. 상태 조회로 놓친 지시를 받아 옵니다. */
        fun onAuthenticated()

        /** `AUTH_RESULT`가 실패함. 오류 코드 이름만 넘깁니다. */
        fun onAuthFailed(reason: String?)
    }

    private val http = OkHttpClient.Builder()
        // 서버가 `PING`을 보내므로 OkHttp의 ping은 쓰지 않습니다. 읽기 제한시간도 WebSocket에서는 끕니다.
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    /** 지금 연결. 연결 관리 스레드에서만 바꿉니다. 보내기는 분석 스레드에서도 하므로 @Volatile입니다. */
    @Volatile
    private var socket: WebSocket? = null

    @Volatile
    private var isAuthenticated = false
    private var failures = 0
    private var isStopped = false

    /** 다음 재연결 예약을 구분합니다. 새로 열면 앞 예약은 할 일 없이 끝납니다. */
    private var generation = 0

    val isConnected: Boolean
        get() = isAuthenticated

    fun start() = scheduler.execute { open() }

    /** 지금 연결을 닫고 바로 다시 엽니다(FCM `CHECK_STATE`). 이미 인증된 연결이 있으면 그대로 둡니다. */
    fun reconnectNow() = scheduler.execute {
        if (isStopped || isAuthenticated) return@execute
        failures = 0
        open()
    }

    /** 인증된 연결이 있으면 보내고 참을 돌려줍니다. 보낼 줄이 쌓여 있으면 보내지 않습니다(자세 분석이 먼저, 할 일 6번). */
    fun send(text: String): Boolean {
        val current = socket ?: return false
        if (!isAuthenticated || current.queueSize() > MAX_QUEUED_BYTES) return false
        return current.send(text)
    }

    fun shutdown() {
        scheduler.execute {
            isStopped = true
            generation++
            socket?.close(NORMAL_CLOSURE, null)
            socket = null
            setAuthenticated(false)
        }
        scheduler.shutdown()
        http.dispatcher.executorService.shutdown()
    }

    private fun open() {
        if (isStopped) return
        generation++
        socket?.cancel()
        socket = null
        setAuthenticated(false)
        val creds = credentials()
        if (creds == null) {
            // 등록 정보가 없으면 열 수 없습니다. 등록 뒤 서비스가 다시 켜질 때 엽니다.
            return
        }
        val url = realtimeUrl(creds.serverUrl)
        if (url == null) {
            scheduleReconnect()
            return
        }
        val request = Request.Builder().url(url).build()
        val opened = generation
        socket = http.newWebSocket(request, Callbacks(opened, creds))
    }

    private fun scheduleReconnect() {
        if (isStopped) return
        failures++
        val scheduled = generation
        scheduler.schedule(ReconnectBackoff.delayMs(failures, random)) {
            if (scheduled == generation) open()
        }
    }

    private fun setAuthenticated(value: Boolean) {
        if (isAuthenticated == value) return
        isAuthenticated = value
        listener.onConnectionChanged(value)
    }

    /** OkHttp 스레드에서 불립니다. 연결 상태를 바꾸는 일은 [scheduler]로 넘깁니다. 앞선 연결의 소식은 버립니다. */
    private inner class Callbacks(private val opened: Int, private val creds: DeviceCredentials) : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            webSocket.send(WsMessages.auth(creds.deviceToken, clock()))
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val message = WsMessages.parse(text)
            if (message is ServerMessage.Ping) {
                webSocket.send(WsMessages.pong(clock()))
            }
            scheduler.execute {
                if (opened != generation) return@execute
                handle(message)
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(NORMAL_CLOSURE, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = lost()

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = lost()

        private fun lost() = scheduler.execute {
            if (opened != generation) return@execute
            socket = null
            setAuthenticated(false)
            scheduleReconnect()
        }
    }

    private fun handle(message: ServerMessage) {
        val now = clock()
        if (message != ServerMessage.Other) incidentMode.onServerContact(now)
        when (message) {
            is ServerMessage.AuthResult -> if (message.isOk) {
                failures = 0
                setAuthenticated(true)
                listener.onAuthenticated()
            } else {
                // 서버가 연결을 끊고, 끊긴 연결은 간격을 늘려 다시 엽니다. 폐기 여부는 상태 조회(401 `DEVICE_TOKEN_REVOKED`)가 정합니다.
                listener.onAuthFailed(message.reason)
            }
            ServerMessage.Ping -> Unit
            is ServerMessage.IncidentModeStart -> incidentMode.start(message.incidentId, now)
            is ServerMessage.IncidentModeStop -> incidentMode.stop(message.incidentId)
            is ServerMessage.RecheckRequest -> incidentMode.onRecheckRequest(message.incidentId, message.recheckRequestId, now)
            is ServerMessage.StreamStart -> stream?.start(message.instruction)
            is ServerMessage.StreamStop -> stream?.stop(message.roomName)
            ServerMessage.Other -> Unit
        }
    }

    companion object {
        /** WebSocket 정상 닫힘 코드(RFC 6455) */
        private const val NORMAL_CLOSURE = 1000 // 숫자 허용: RFC 6455 닫힘 코드

        /**
         * 보내지 못하고 쌓인 바이트가 이보다 많으면 새 좌표를 보내지 않습니다. 관절 33개 프레임이 2KB 안팎이라 약 2초 분량입니다.
         * 설정 키가 없어 여기에 둡니다(PR 본문).
         */
        private const val MAX_QUEUED_BYTES = 20_000L // 숫자 허용: 보낼 줄 상한(설정 키 없음, PR 본문)

        /** 서버 주소(`https://…`)에서 WebSocket 주소(`wss://…/api/v1/realtime`)를 만듭니다. 형식이 틀리면 `null` */
        fun realtimeUrl(serverUrl: String): String? {
            val base = serverUrl.trimEnd('/')
            return when {
                base.startsWith("https://") -> "wss://" + base.removePrefix("https://") + REALTIME_PATH
                base.startsWith("http://") -> "ws://" + base.removePrefix("http://") + REALTIME_PATH
                else -> null
            }
        }

        private const val REALTIME_PATH = "/api/v1/realtime"
    }
}
