import groovy.json.JsonOutput
import java.net.URI
import java.security.MessageDigest
import java.util.Properties
import org.yaml.snakeyaml.Yaml

plugins {
    id("com.android.application")
}

// ── 앱 버전 ──
// 원본은 version.properties의 versionName(주.부.수)입니다. versionCode는 담당자 앱과 같은 규칙 `주*10000 + 부*100 + 수`(최소 1)입니다.
val versionProps = Properties().apply { rootProject.file("version.properties").inputStream().use { load(it) } }
val detectAppVersion: String = versionProps.getProperty("versionName") ?: throw GradleException("version.properties에 versionName이 없습니다.")
val detectAppVersionParts = detectAppVersion.split(".").map { it.toInt() }
check(detectAppVersionParts.size == 3) { "versionName은 주.부.수 형식이어야 합니다: $detectAppVersion" }
val detectAppVersionCode = maxOf(1, detectAppVersionParts[0] * 10000 + detectAppVersionParts[1] * 100 + detectAppVersionParts[2])

// APK 배포 워크플로가 담당자 앱과 같은 방식으로 버전을 읽을 수 있게 둡니다(워크플로에 감지 앱을 더하는 일은 별도, 인프라 리뷰).
tasks.register("printAppVersion") {
    val code = detectAppVersionCode
    val name = detectAppVersion
    doLast {
        println("versionCode=$code")
        println("versionName=$name")
    }
}

// ── release 서명 ──
// 담당자 앱(#225)과 keystore 하나를 같이 쓰고 키만 따로 둡니다(명세 02 F-OPS-07, 부록 B 256번). 키 별칭은 `DETECT_APP_KEY_ALIAS`입니다.
// 값은 환경변수로만 받습니다. ANDROID_KEYSTORE_PATH가 없으면(로컬·PR 검사) 서명 설정을 만들지 않습니다.
val releaseKeystorePath = System.getenv("ANDROID_KEYSTORE_PATH").orEmpty()
if (releaseKeystorePath.isNotEmpty()) {
    val missing = listOf("ANDROID_KEYSTORE_PASSWORD", "DETECT_APP_KEY_ALIAS", "ANDROID_KEY_PASSWORD").filter { System.getenv(it).isNullOrEmpty() }
    if (missing.isNotEmpty()) {
        throw GradleException("ANDROID_KEYSTORE_PATH가 있으면 서명 값도 있어야 합니다. 비어 있는 값: ${missing.joinToString(", ")}")
    }
}

// ── 시험용 감지 값 ──
// 감지 앱은 타이머·임계값 숫자를 코드와 앱 자원에 두지 않고 서버 설정 `GET /devices/{deviceId}/config`(#95)만 씁니다(02 F-DEV-06 3번, 이슈 #627).
// 이 단계는 단위 시험(DetectionRulesTest, DeviceConfigTest, 규칙 측정 RuleMeasureTest)만 씁니다. 앱(APK)에는 들어가지 않습니다.
// 앱이 읽는 키(`KEY_` 상수, 서버 응답 `detection` 아래의 `절.camelCase키`)를 config/detection.yaml `common.절.snake_case키`에서 찾아
// 서버 응답의 `detection`과 같은 모양으로 씁니다. 키가 config/detection.yaml에 없으면 빌드가 실패합니다.
// 프로필마다 다른 키(`profiles.<이름>.절.키`)는 파일의 `profile`과 관계없이 운영 프로필(`operation`) 값을 common에 덮어 씁니다.
// 시연 프로필로 바꿔도 시험과 규칙 측정의 기준이 달라지지 않게 하려는 것입니다(#662).
abstract class GenerateTestDetectionConfig : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val detectionYaml: RegularFileProperty

    @get:InputFiles
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val keySources: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun generate() {
        val root: Map<String, Any?> = detectionYaml.get().asFile.inputStream().use { Yaml().load(it) }
            ?: throw GradleException("config/detection.yaml이 비어 있습니다.")
        val fileCommon = root["common"] as? Map<*, *> ?: throw GradleException("config/detection.yaml에 common이 없습니다.")
        val operation = ((root["profiles"] as? Map<*, *>)?.get("operation") as? Map<*, *>)
            ?: throw GradleException("config/detection.yaml에 profiles.operation이 없습니다.")
        val common: Map<*, *> = (fileCommon.keys + operation.keys).associateWith { section ->
            ((fileCommon[section] as? Map<*, *>).orEmpty()) + ((operation[section] as? Map<*, *>).orEmpty())
        }
        val keys = keySources.files.flatMap { file ->
            Regex("""const val KEY_\w+ = "(\w+)\.(\w+)"""").findAll(file.readText()).map { it.groupValues[1] to it.groupValues[2] }.toList()
        }
        if (keys.isEmpty()) {
            throw GradleException("DeviceConfig.kt·DetectionRules.kt·LyingRules.kt·ShadowRecordRules.kt에서 앱이 읽는 키(KEY_ 상수)를 찾지 못했습니다.")
        }
        fun snake(key: String) = key.replace(Regex("([A-Z])")) { "_" + it.value.lowercase() }
        val missing = keys.filter { (section, key) -> (common[section] as? Map<*, *>)?.containsKey(snake(key)) != true }
        if (missing.isNotEmpty()) {
            throw GradleException("앱이 읽는 키가 config/detection.yaml의 common·profiles.operation에 없습니다: ${missing.joinToString(", ") { "${it.first}.${snake(it.second)}" }}")
        }
        val detection = keys.groupBy({ it.first }, { it.second }).mapValues { (section, names) ->
            val values = common[section] as Map<*, *>
            names.associateWith { values[snake(it)] }
        }
        val json = JsonOutput.prettyPrint(JsonOutput.toJson(mapOf("source" to "config/detection.yaml", "detection" to detection)))
        val dir = outputDir.get().asFile
        dir.deleteRecursively()
        dir.mkdirs()
        File(dir, "test-detection-config.json").writeText(json + "\n")
    }
}

// ── 자세 추정 모델 ──
// MediaPipe Pose Landmarker(full, float16). 저장소에 올리지 않고 빌드 때 받아 해시를 확인한 뒤 assets에 넣습니다.
abstract class DownloadPoseModel : DefaultTask() {
    @get:Input
    abstract val url: Property<String>

    @get:Input
    abstract val sha256: Property<String>

    @get:Input
    abstract val fileName: Property<String>

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun download() {
        val target = outputDir.get().file(fileName.get()).asFile
        // 예전 빌드가 받은 다른 모델(예: lite)이 남아 APK에 같이 들어가지 않게, 지금 받을 파일 말고는 지웁니다.
        outputDir.get().asFile.listFiles()?.filter { it != target }?.forEach { it.deleteRecursively() }
        if (target.isFile && sha256Of(target.readBytes()) == sha256.get()) {
            return
        }
        target.parentFile.mkdirs()
        val bytes = URI(url.get()).toURL().openStream().use { it.readBytes() }
        val actual = sha256Of(bytes)
        if (actual != sha256.get()) {
            throw GradleException("자세 모델 해시가 다릅니다. 기대 ${sha256.get()}, 받은 값 $actual")
        }
        target.writeBytes(bytes)
    }

    private fun sha256Of(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}

val generateTestDetectionConfig = tasks.register<GenerateTestDetectionConfig>("generateTestDetectionConfig") {
    detectionYaml.set(rootProject.layout.projectDirectory.file("../../config/detection.yaml"))
    keySources.from(
        layout.projectDirectory.file("src/main/kotlin/cloud/carenoteai/detect/config/DeviceConfig.kt"),
        layout.projectDirectory.file("src/main/kotlin/cloud/carenoteai/detect/config/DetectionRules.kt"),
        layout.projectDirectory.file("src/main/kotlin/cloud/carenoteai/detect/config/LyingRules.kt"),
        layout.projectDirectory.file("src/main/kotlin/cloud/carenoteai/detect/config/ShadowRecordRules.kt"),
    )
    outputDir.set(layout.buildDirectory.dir("generated/detector/test-config"))
}

val downloadPoseModel = tasks.register<DownloadPoseModel>("downloadPoseModel") {
    url.set("https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task")
    sha256.set("5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1")
    fileName.set("pose_landmarker_full.task")
    outputDir.set(layout.buildDirectory.dir("generated/detector/model-assets"))
}

// ── Firebase(FCM) ──
// 감지 앱용 Firebase 설정(google-services.json)은 저장소에 넣지 않습니다(.gitignore). 사람이 팀 Firebase 프로젝트에 감지 앱을 등록해 받은 파일을 app/에 둡니다.
// 파일이 없으면 플러그인을 쓰지 않고, FCM 없이 빌드됩니다(WebSocket과 상태 조회만으로 사건 모드를 받음, 이슈 #122). 담당자 앱과 같은 방식입니다.
if (file("google-services.json").isFile) {
    apply(plugin = "com.google.gms.google-services")
} else {
    logger.info("google-services.json이 없어 FCM 없이 빌드합니다.")
}

android {
    namespace = "cloud.carenoteai.detect"
    compileSdk = 37

    defaultConfig {
        applicationId = "cloud.carenoteai.detect"
        // MediaPipe tasks-vision이 API 28 이상을 요구합니다.
        minSdk = 28
        targetSdk = 37
        versionCode = detectAppVersionCode
        versionName = detectAppVersion
        // 홈 화면 앱 이름에 버전을 붙여 어느 빌드가 깔렸는지 바로 보이게 합니다(12/15 사용자 결정, 이슈 #651).
        // version.properties의 versionName을 올리면 이름도 함께 바뀝니다. res/values/strings.xml에는 app_name을 두지 않습니다.
        resValue("string", "app_name", "돌봄 감지 $detectAppVersion")
    }

    signingConfigs {
        if (releaseKeystorePath.isNotEmpty()) {
            create("release") {
                storeFile = file(releaseKeystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("DETECT_APP_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (releaseKeystorePath.isNotEmpty()) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    buildFeatures {
        buildConfig = true
        // 앱 이름("돌봄 감지 <versionName>")을 defaultConfig의 resValue로 만듭니다(이슈 #651).
        resValues = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    androidResources {
        // 모델 파일은 압축하지 않아야 MediaPipe가 바로 엽니다.
        noCompress += "task"
    }
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(downloadPoseModel, DownloadPoseModel::outputDir)
    }
}

// 서버 시험(backend/api)과 같은 입력·결과를 읽는 낙상 판정 견본입니다(FallScoreParityTest, fall-verification-parity.test.ts).
val fallFixtures = rootProject.layout.projectDirectory.dir("../../backend/api/src/devices/fixtures")
val skeletonContract = rootProject.layout.projectDirectory.file("../../packages/contracts/src/messages/skeleton.ts")

// 단위 시험이 실제 config/detection.yaml에서 만든 감지 값을 읽어 보게 합니다(DeviceConfigTest, DetectionRulesTest, RuleMeasureTest).
tasks.withType<Test>().configureEach {
    dependsOn(generateTestDetectionConfig)
    // 규칙 판정 측정(#539)의 자료 폴더. 자료는 저장소 밖에 있고, 값이 바뀌면 시험을 다시 돌립니다.
    inputs.property("fallPoseDataDir", providers.environmentVariable("FALL_POSE_DATA_DIR").orElse(""))
    inputs.dir(fallFixtures).withPathSensitivity(PathSensitivity.RELATIVE)
    inputs.file(skeletonContract).withPathSensitivity(PathSensitivity.NONE)
    systemProperty("detector.fallFixturesDir", fallFixtures.asFile.absolutePath)
    systemProperty("detector.skeletonContractPath", skeletonContract.asFile.absolutePath)
    systemProperty(
        "detector.yamlDetectionPath",
        generateTestDetectionConfig.get().outputDir.get().file("test-detection-config.json").asFile.absolutePath,
    )
}

// 섀도 낙상 모델 추론(#596)의 ONNX Runtime은 실기기(ARM)용만 넣습니다. x86·x86_64용(약 43MB)을 빼 APK가 덜 커지게 합니다.
// x86 에뮬레이터에서는 모델을 열지 못해 섀도 점수가 `null`이고(03 F-DET-02 "못 냈을 때"), 규칙 판정·경보·전송은 그대로입니다.
android {
    packaging {
        jniLibs {
            excludes += setOf("lib/x86/libonnxruntime*.so", "lib/x86_64/libonnxruntime*.so")
        }
    }
}

dependencies {
    val cameraVersion = "1.7.0"
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.activity:activity-ktx:1.13.0")
    // #122 firebase-messaging이 끌고 오는 옛 fragment 1.1.0을 올린다(권한 요청 registerForActivityResult는 1.3.0 이상 필요).
    implementation("androidx.fragment:fragment-ktx:1.8.9")
    implementation("androidx.lifecycle:lifecycle-service:2.11.1")
    implementation("androidx.camera:camera-core:$cameraVersion")
    implementation("androidx.camera:camera-camera2:$cameraVersion")
    implementation("androidx.camera:camera-lifecycle:$cameraVersion")
    implementation("androidx.camera:camera-view:$cameraVersion")
    implementation("com.google.mediapipe:tasks-vision:1.3.0")
    // QR 읽기(DT-020). Play 서비스 없이 도는 순수 Java 해독기
    implementation("com.google.zxing:core:3.5.4")
    // 실시간 좌표 WebSocket(이슈 #122, 명세 06장 5)
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // FCM 데이터 메시지 `CHECK_STATE` 받기(이슈 #122). google-services.json이 없어도 빌드됩니다. 담당자 앱과 같은 판입니다.
    implementation("com.google.firebase:firebase-messaging:25.0.1")
    // 실시간 영상 송출(이슈 #185, 명세 03 F-LIVE-03). CameraX 프레임을 직접 넣는 방식(VideoCapturer)을 씁니다.
    implementation("io.livekit:livekit-android:2.32.0")
    // 송출 연결을 코루틴 하나로 돌립니다(LiveKit이 이미 끌고 오는 판).
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    // 섀도 낙상 모델 추론(이슈 #596, 03 F-DET-02). 모델 파일은 APK에 넣지 않고 원격으로 받습니다(#651).
    implementation("com.microsoft.onnxruntime:onnxruntime-android:1.22.0")

    testImplementation("junit:junit:4.13.2")
    // 단위 시험(JVM)에서 android.jar의 org.json 빈 구현 대신 실제 구현을 씁니다.
    testImplementation("org.json:json:20250517")
}
