// 감지 앱(Android, Kotlin) Gradle 프로젝트 (이슈 #96). 모노레포의 pnpm 작업과 따로 빌드합니다.
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "detector-android"
include(":app")
