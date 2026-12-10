#include "shim.h"

#include <stdio.h>
#include <string.h>
#include <unicode/uchar.h>
#include <unicode/uclean.h>
#include <unicode/ucol.h>
#include <unicode/udata.h>
#include <unicode/icudataver.h>
#include <unicode/putil.h>

static const struct {
    UColAttribute key;
    UColAttributeValue value;
    const char *description;
} options[] = {
    {UCOL_STRENGTH, UCOL_SECONDARY, "strength=secondary"},
    {UCOL_NORMALIZATION_MODE, UCOL_ON, "normalization=on"},
    {UCOL_ALTERNATE_HANDLING, UCOL_NON_IGNORABLE, "alternate=non-ignorable"},
    {UCOL_CASE_LEVEL, UCOL_OFF, "case-level=off"},
    {UCOL_CASE_FIRST, UCOL_OFF, "case-first=off"},
    {UCOL_NUMERIC_COLLATION, UCOL_OFF, "numeric=off"},
    {UCOL_FRENCH_COLLATION, UCOL_OFF, "backward-secondary=off"},
};

static int is_root(const char *locale) {
    return locale && (!*locale || strcmp(locale, "root") == 0);
}

static void print_version(const char *key, const UVersionInfo version) {
    char text[U_MAX_VERSION_STRING_LENGTH];
    u_versionToString(version, text);
    fprintf(stderr, " %s=%s", key, text);
}

void *r165_probe_open(void) {
    UErrorCode status = U_ZERO_ERROR;
    UCollator *collator = NULL;
    const char *step = "initialize linked ICU data";
    u_setDataDirectory("");
    udata_setFileAccess(UDATA_NO_FILES, &status);
    u_init(&status);
    UVersionInfo icu, data, unicode, collation, uca;
    u_getDataVersion(data, &status);
    if (U_FAILURE(status)) goto fail;

    step = "verify static library version";
    u_getVersion(icu);
    if (icu[0] != U_ICU_VERSION_MAJOR_NUM || icu[1] != U_ICU_VERSION_MINOR_NUM ||
        icu[2] != U_ICU_VERSION_PATCHLEVEL_NUM || icu[3] != U_ICU_VERSION_BUILDLEVEL_NUM) goto fail;

    step = "open root collator";
    collator = ucol_open("root", &status);
    if (U_FAILURE(status) || !collator) goto fail;
    step = "verify effective root locale";
    const char *valid = ucol_getLocaleByType(collator, ULOC_VALID_LOCALE, &status);
    const char *actual = ucol_getLocaleByType(collator, ULOC_ACTUAL_LOCALE, &status);
    if (U_FAILURE(status) || !is_root(valid) || !is_root(actual)) goto fail;

    for (size_t i = 0; i < sizeof options / sizeof *options; ++i) {
        step = options[i].description;
        ucol_setAttribute(collator, options[i].key, options[i].value, &status);
        UColAttributeValue observed = ucol_getAttribute(collator, options[i].key, &status);
        if (U_FAILURE(status) || observed != options[i].value) goto fail;
    }

    u_getUnicodeVersion(unicode);
    ucol_getVersion(collator, collation);
    ucol_getUCAVersion(collator, uca);
    fprintf(stderr, "ICU4C header=%s", U_ICU_VERSION);
    print_version("library", icu);
    print_version("data", data);
    print_version("Unicode", unicode);
    print_version("collation", collation);
    print_version("UCA", uca);
    fprintf(stderr, " valid=root actual=root file-access=none");
    for (size_t i = 0; i < sizeof options / sizeof *options; ++i) {
        fprintf(stderr, " %s", options[i].description);
    }
    fputc('\n', stderr);
    return collator;

fail:
    fprintf(stderr, "ICU4C setup: %s (%s)\n", step, u_errorName(status));
    if (collator) ucol_close(collator);
    return NULL;
}

void r165_probe_close(void *collator) {
    ucol_close(collator);
}

int32_t r165_probe_compare(void *collator, const uint8_t *a, int32_t a_len,
                          const uint8_t *b, int32_t b_len) {
    if (!collator || a_len < 0 || b_len < 0 || (!a && a_len) || (!b && b_len)) return 2;
    UErrorCode status = U_ZERO_ERROR;
    UCollationResult order = ucol_strcollUTF8(collator,
        a ? (const char *)a : "", a_len, b ? (const char *)b : "", b_len, &status);
    if (U_FAILURE(status)) {
        fprintf(stderr, "ICU4C compare: %s\n", u_errorName(status));
        return 2;
    }
    return order;
}
