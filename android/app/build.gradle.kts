plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "ai.nexus.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "ai.nexus.app"
        minSdk = 24
        targetSdk = 34
        versionCode = 1
        versionName = "1.0.0"

        // The assistant runs against the NEXUS AI backend. Override at build time
        // with -PnexusAppUrl=https://your-host or the NEXUS_APP_URL env var.
        val appUrl = (project.findProperty("nexusAppUrl") as String?)
            ?: System.getenv("NEXUS_APP_URL")
            ?: ""
        buildConfigField("String", "APP_URL", "\"$appUrl\"")
    }

    buildTypes {
        debug {
            applicationIdSuffix = ""
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
}
