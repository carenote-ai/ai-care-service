// 빌드 때 config/detection.yaml을 읽으려고 YAML 해석기를 빌드 스크립트에 둡니다(app/build.gradle.kts의 기본 설정 자원 생성).
buildscript {
    repositories {
        mavenCentral()
    }
    dependencies {
        classpath("org.yaml:snakeyaml:2.5")
        // FCM 데이터 메시지 `CHECK_STATE`(이슈 #122). 담당자 앱(apps/care-app/android)과 같은 판입니다.
        // app/google-services.json이 있을 때만 app이 이 플러그인을 씁니다.
        classpath("com.google.gms:google-services:4.5.0")
    }
}

plugins {
    // 담당자 앱(apps/care-app/android)과 같은 AGP. AGP 9는 Kotlin 지원이 들어 있어 Kotlin 플러그인을 따로 두지 않습니다.
    id("com.android.application") version "9.4.1" apply false
}
