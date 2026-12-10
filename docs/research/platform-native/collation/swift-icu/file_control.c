#include <stdio.h>
#include <string.h>
#include <unicode/putil.h>
#include <unicode/udata.h>

int main(int argc, char **argv) {
    if (argc != 2 || argv[1][0] != '/') {
        fputs("expected an absolute ICU data directory\n", stderr);
        return 2;
    }
    u_setDataDirectory(argv[1]);
    if (strcmp(u_getDataDirectory(), argv[1]) != 0) {
        fputs("ICU did not retain the requested data directory\n", stderr);
        return 2;
    }

    UErrorCode status = U_ZERO_ERROR;
    udata_setFileAccess(UDATA_NO_FILES, &status);
    if (U_FAILURE(status)) {
        fprintf(stderr, "ICU file access setup: %s\n", u_errorName(status));
        return 2;
    }
    // The same package/tree lookup as CollationRoot::load, without i18n.
    UDataMemory *data = udata_open(U_ICUDATA_NAME U_TREE_SEPARATOR_STRING "coll",
                                  "icu", "ucadata", &status);
    if (data == NULL && status == U_FILE_ACCESS_ERROR) {
        puts("coll/ucadata.icu: U_FILE_ACCESS_ERROR");
        return 3;
    }
    if (U_FAILURE(status) || data == NULL || udata_getMemory(data) == NULL) {
        fprintf(stderr, "ICU common-data lookup: %s\n", u_errorName(status));
        udata_close(data);
        return 2;
    }
    udata_close(data);
    puts("coll/ucadata.icu: LOADED");
    return 0;
}