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

// ── 기본 설정 자원 ──
// 감지 앱은 타이머·임계값 숫자를 코드에 두지 않습니다(02 F-DEV-06). 서버 설정 `GET /devices/{deviceId}/config`(#95)를 받기 전까지는
// 빌드 때 config/detection.yaml의 `common` 중 앱이 읽는 키만 assets/default-config.json으로 넣고 그 값을 씁니다(지휘 결정 12/12, 사용자 결정 12/13).
// 앱이 읽는 키는 `KEY_` 상수가 원본입니다: `device.*`는 DeviceConfig.kt(`"키"`), 자세·낙상 판정은 DetectionRules.kt(`"절.키"`).
// 그 키가 config/detection.yaml에 없으면 빌드가 실패합니다. 값을 바꾸려면 config/detection.yaml만 고칩니다.
abstract class GenerateDefaultDeviceConfig : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val detectionYaml: RegularFileProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val deviceConfigSource: RegularFileProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val detectionRulesSource: RegularFileProperty

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun generate() {
        val root: Map<String, Any?> = detectionYaml.get().asFile.inputStream().use { Yaml().load(it) }
            ?: throw GradleException("config/detection.yaml이 비어 있습니다.")
        val common = root["common"] as? Map<*, *> ?: throw GradleException("config/detection.yaml에 common이 없습니다.")
        val device = common["device"] as? Map<*, *> ?: throw GradleException("config/detection.yaml에 common.device가 없습니다.")
        val appKeys = Regex("""const val KEY_\w+ = "(\w+)"""").findAll(deviceConfigSource.get().asFile.readText()).map { it.groupValues[1] }.toList()
        if (appKeys.isEmpty()) {
            throw GradleException("DeviceConfig.kt에서 앱이 읽는 키(KEY_ 상수)를 찾지 못했습니다.")
        }
        val missing = appKeys.filter { !device.containsKey(it) }
        if (missing.isNotEmpty()) {
            throw GradleException("앱이 읽는 키가 config/detection.yaml의 common.device에 없습니다: ${missing.joinToString(", ")}")
        }
        val picked = appKeys.associateWith { device[it] }
        val rules = pickRules(common, root)
        val json = JsonOutput.prettyPrint(JsonOutput.toJson(mapOf("source" to "config/detection.yaml", "device" to picked) + rules))
        val dir = outputDir.get().asFile
        dir.deleteRecursively()
        dir.mkdirs()
        File(dir, "default-config.json").writeText(json + "\n")
    }

    /** DetectionRules.kt의 `절.키`를 common에서 고릅니다. 프로필마다 다른 값은 서버 설정(#95)이 정하므로 빌드 때 넣지 않습니다. */
    private fun pickRules(common: Map<*, *>, root: Map<String, Any?>): Map<String, Map<String, Any?>> {
        val keys = Regex("""const val KEY_\w+ = "(\w+)\.(\w+)"""").findAll(detectionRulesSource.get().asFile.readText())
            .map { it.groupValues[1] to it.groupValues[2] }.toList()
        if (keys.isEmpty()) {
            throw GradleException("DetectionRules.kt에서 앱이 읽는 키(KEY_ 상수)를 찾지 못했습니다.")
        }
        val missing = keys.filter { (section, key) -> (common[section] as? Map<*, *>)?.containsKey(key) != true }
        if (missing.isNotEmpty()) {
            throw GradleException("앱이 읽는 키가 config/detection.yaml의 common에 없습니다: ${missing.joinToString(", ") { "${it.first}.${it.second}" }}")
        }
        val profiles = (root["profiles"] as? Map<*, *>).orEmpty()
        val overridden = keys.filter { (section, key) -> profiles.values.any { ((it as? Map<*, *>)?.get(section) as? Map<*, *>)?.containsKey(key) == true } }
        if (overridden.isNotEmpty()) {
            throw GradleException("프로필마다 다른 키는 빌드 때 넣을 수 없습니다: ${overridden.joinToString(", ") { "${it.first}.${it.second}" }}")
        }
        return keys.groupBy({ it.first }, { it.second }).mapValues { (section, names) ->
            val values = common[section] as Map<*, *>
            names.associateWith { values[it] }
        }
    }
}

// ── 자세 추정 모델 ──
// MediaPipe Pose Landmarker(lite). 저장소에 올리지 않고 빌드 때 받아 해시를 확인한 뒤 assets에 넣습니다.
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

val generateDefaultDeviceConfig = tasks.register<GenerateDefaultDeviceConfig>("generateDefaultDeviceConfig") {
    detectionYaml.set(rootProject.layout.projectDirectory.file("../../config/detection.yaml"))
    deviceConfigSource.set(layout.projectDirectory.file("src/main/kotlin/cloud/carenoteai/detect/config/DeviceConfig.kt"))
    detectionRulesSource.set(layout.projectDirectory.file("src/main/kotlin/cloud/carenoteai/detect/config/DetectionRules.kt"))
    outputDir.set(layout.buildDirectory.dir("generated/detector/config-assets"))
}

val downloadPoseModel = tasks.register<DownloadPoseModel>("downloadPoseModel") {
    url.set("https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task")
    sha256.set("59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a")
    fileName.set("pose_landmarker_lite.task")
    outputDir.set(layout.buildDirectory.dir("generated/detector/model-assets"))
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
        variant.sources.assets?.addGeneratedSourceDirectory(generateDefaultDeviceConfig, GenerateDefaultDeviceConfig::outputDir)
        variant.sources.assets?.addGeneratedSourceDirectory(downloadPoseModel, DownloadPoseModel::outputDir)
    }
}

// 서버 시험(backend/api)과 같은 입력·결과를 읽는 낙상 판정 견본입니다(FallScoreParityTest, fall-verification-parity.test.ts).
val fallFixtures = rootProject.layout.projectDirectory.dir("../../backend/api/src/devices/fixtures")
val skeletonContract = rootProject.layout.projectDirectory.file("../../packages/contracts/src/messages/skeleton.ts")

// 단위 시험이 실제 config/detection.yaml에서 만든 기본 설정 자원을 읽어 보게 합니다(DeviceConfigTest, DetectionRulesTest).
tasks.withType<Test>().configureEach {
    dependsOn(generateDefaultDeviceConfig)
    // 규칙 판정 측정(#539)의 자료 폴더. 자료는 저장소 밖에 있고, 값이 바뀌면 시험을 다시 돌립니다.
    inputs.property("fallPoseDataDir", providers.environmentVariable("FALL_POSE_DATA_DIR").orElse(""))
    inputs.dir(fallFixtures).withPathSensitivity(PathSensitivity.RELATIVE)
    inputs.file(skeletonContract).withPathSensitivity(PathSensitivity.NONE)
    systemProperty("detector.fallFixturesDir", fallFixtures.asFile.absolutePath)
    systemProperty("detector.skeletonContractPath", skeletonContract.asFile.absolutePath)
    systemProperty(
        "detector.defaultConfigPath",
        generateDefaultDeviceConfig.get().outputDir.get().file("default-config.json").asFile.absolutePath,
    )
}

dependencies {
    val cameraVersion = "1.7.0"
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.lifecycle:lifecycle-service:2.11.1")
    implementation("androidx.camera:camera-core:$cameraVersion")
    implementation("androidx.camera:camera-camera2:$cameraVersion")
    implementation("androidx.camera:camera-lifecycle:$cameraVersion")
    implementation("androidx.camera:camera-view:$cameraVersion")
    implementation("com.google.mediapipe:tasks-vision:1.3.0")
    // QR 읽기(DT-020). Play 서비스 없이 도는 순수 Java 해독기
    implementation("com.google.zxing:core:3.5.4")

    testImplementation("junit:junit:4.13.2")
    // 단위 시험(JVM)에서 android.jar의 org.json 빈 구현 대신 실제 구현을 씁니다.
    testImplementation("org.json:json:20250517")
}
