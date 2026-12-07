#include <jni.h>
#include "_cgo_export.h"

JNIEXPORT jint JNICALL Java_Probe_rename(JNIEnv *env, jclass probe, jbyteArray path,
                                       jbyteArray id, jbyteArray title) {
    (void)probe;
    jbyteArray input[] = {path, id, title};
    jbyte *bytes[3] = {0};
    jint status = 2;
    for (int i = 0; i < 3; ++i) {
        bytes[i] = (*env)->GetByteArrayElements(env, input[i], NULL);
        if (bytes[i] == NULL) goto release;
    }
    status = ListsGoRename((char *)bytes[0], (char *)bytes[1], (char *)bytes[2]);
release:
    for (int i = 0; i < 3; ++i) {
        if (bytes[i] != NULL) (*env)->ReleaseByteArrayElements(env, input[i], bytes[i], JNI_ABORT);
    }
    return status;
}
