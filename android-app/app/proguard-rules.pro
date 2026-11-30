# Shrink only: keep names, so reflection in WorkManager/Room/Glance/Health Connect and stack traces stay intact.
-dontobfuscate
-keep class org.sakethmetta.cutlog.** { *; }

# sherpa-onnx (natural voice): the native library looks these classes and fields up by name over JNI.
-keep class com.k2fsa.sherpa.onnx.** { *; }
