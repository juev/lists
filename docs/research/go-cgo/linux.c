#include "liblistsgo.h"

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    return ListsGoRename(argv[1], argv[2], argv[3]);
}
