package cloud.carenoteai.detect.crash

import java.io.InputStream

/**
 * Android가 남긴 네이티브 종료 기록(tombstone, protobuf)에서 종료된 스레드의 이름과 코드 위치만 꺼냅니다.
 * 형식은 AOSP `system/core/debuggerd/proto/tombstone.proto`입니다. 메모리 내용과 오류 메시지는 읽지 않습니다.
 */
object NativeCrash {
    private const val TOMBSTONE_TID = 6 // 숫자 허용: protobuf 칸 번호
    private const val TOMBSTONE_THREADS = 16 // 숫자 허용: protobuf 칸 번호
    private const val ENTRY_KEY = 1 // 숫자 허용: protobuf 칸 번호
    private const val ENTRY_VALUE = 2 // 숫자 허용: protobuf 칸 번호
    private const val THREAD_NAME = 2 // 숫자 허용: protobuf 칸 번호
    private const val THREAD_BACKTRACE = 4 // 숫자 허용: protobuf 칸 번호
    private const val FRAME_FUNCTION = 4 // 숫자 허용: protobuf 칸 번호
    private const val FRAME_FILE = 6 // 숫자 허용: protobuf 칸 번호
    private const val MAX_FRAMES = 8 // 숫자 허용: 남길 코드 위치 수(설정값 아님)

    /** 읽지 못하면 비어 있습니다. */
    fun linesOf(input: InputStream): List<String> = try {
        val tombstone = ProtoFields.parse(input.readBytes())
        val tid = tombstone.numbers(TOMBSTONE_TID).firstOrNull()
        val thread = tombstone.messages(TOMBSTONE_THREADS)
            .firstOrNull { it.numbers(ENTRY_KEY).firstOrNull() == tid }
            ?.messages(ENTRY_VALUE)?.firstOrNull()
        if (thread == null) {
            emptyList()
        } else {
            listOf("스레드 ${thread.texts(THREAD_NAME).firstOrNull().orEmpty()}") + thread.messages(THREAD_BACKTRACE).take(MAX_FRAMES).map {
                val file = it.texts(FRAME_FILE).firstOrNull().orEmpty().substringAfterLast('/')
                "  $file ${it.texts(FRAME_FUNCTION).firstOrNull().orEmpty()}".trimEnd()
            }
        }
    } catch (_: Exception) {
        emptyList()
    }
}

/** protobuf 한 메시지의 칸들. 필요한 형식(숫자, 길이가 있는 값)만 읽고 나머지는 건너뜁니다. */
internal class ProtoFields private constructor(private val fields: List<Pair<Int, Any>>) {
    fun numbers(id: Int): List<Long> = fields.filter { it.first == id }.mapNotNull { it.second as? Long }

    fun texts(id: Int): List<String> = bytes(id).map { it.decodeToString() }

    fun messages(id: Int): List<ProtoFields> = bytes(id).map(::parse)

    private fun bytes(id: Int): List<ByteArray> = fields.filter { it.first == id }.mapNotNull { it.second as? ByteArray }

    companion object {
        private const val VARINT = 0 // 숫자 허용: protobuf 형식 번호
        private const val FIXED64 = 1 // 숫자 허용: protobuf 형식 번호
        private const val BYTES = 2 // 숫자 허용: protobuf 형식 번호
        private const val FIXED32 = 5 // 숫자 허용: protobuf 형식 번호
        private const val TYPE_BITS = 3 // 숫자 허용: protobuf 형식 비트 수
        private const val TYPE_MASK = 7L // 숫자 허용: protobuf 형식 비트
        private const val PAYLOAD_BITS = 7 // 숫자 허용: varint 한 바이트의 값 비트 수
        private const val PAYLOAD_MASK = 0x7F // 숫자 허용: varint 값 비트
        private const val MORE_BIT = 0x80 // 숫자 허용: varint 이어짐 비트

        fun parse(data: ByteArray): ProtoFields {
            var at = 0
            fun varint(): Long {
                var value = 0L
                var shift = 0
                while (true) {
                    val byte = data[at++].toInt()
                    value = value or ((byte and PAYLOAD_MASK).toLong() shl shift)
                    if (byte and MORE_BIT == 0) return value
                    shift += PAYLOAD_BITS
                }
            }
            val fields = mutableListOf<Pair<Int, Any>>()
            while (at < data.size) {
                val tag = varint()
                val id = (tag shr TYPE_BITS).toInt()
                when (val type = (tag and TYPE_MASK).toInt()) {
                    VARINT -> fields += id to varint()
                    FIXED64 -> at += Long.SIZE_BYTES
                    FIXED32 -> at += Int.SIZE_BYTES
                    BYTES -> {
                        val size = varint().toInt()
                        fields += id to data.copyOfRange(at, at + size)
                        at += size
                    }
                    else -> throw IllegalArgumentException("모르는 protobuf 형식: $type")
                }
            }
            return ProtoFields(fields)
        }
    }
}
