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
        // LiveKit(#185)이 쓰는 audioswitch만 JitPack에 있습니다. 다른 의존성이 JitPack에서 오지 않게 이 그룹 하나로 막습니다.
        exclusiveContent {
            forRepository { maven("https://jitpack.io") }
            filter { includeGroup("com.github.davidliu") }
        }
    }
}

rootProject.name = "detector-android"
include(":app")
