#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <mach-o/dyld.h>
#include <libgen.h>
#include <limits.h>

/* Development Electron is launched as a normal executable. This wrapper loads
 * the task-policy fix before Chromium starts, then replaces itself with the
 * original Electron binary so every launch path picks up the library.
 */
int main(int argc, char **argv) {
  char executable[4096];
  uint32_t size = sizeof(executable);
  if (_NSGetExecutablePath(executable, &size) != 0) return 1;
  /* Electron's npm launcher enters through the Electron.app compatibility
   * symlink. LaunchServices needs the real YAAM.app path for the Dock tile. */
  char directory_buffer[PATH_MAX];
  if (!realpath(executable, directory_buffer)) {
    perror("YAAM: resolve executable");
    return 1;
  }
  char *directory = dirname(directory_buffer);
  char real_binary[4096];
  char library[4096];
  snprintf(real_binary, sizeof(real_binary), "%s/ElectronBin", directory);
  snprintf(library, sizeof(library), "%s/libYAAM-task-policy.dylib", directory);
  if (access(real_binary, X_OK) != 0) {
    fprintf(stderr, "YAAM: missing Electron binary at %s\n", real_binary);
    return 1;
  }
  const char *existing = getenv("DYLD_INSERT_LIBRARIES");
  char libraries[8192];
  if (existing && existing[0] && !strstr(existing, "libYAAM-task-policy.dylib")) {
    snprintf(libraries, sizeof(libraries), "%s:%s", library, existing);
  } else if (!existing || !existing[0]) {
    snprintf(libraries, sizeof(libraries), "%s", library);
  } else {
    snprintf(libraries, sizeof(libraries), "%s", existing);
  }
  setenv("DYLD_INSERT_LIBRARIES", libraries, 1);
  argv[0] = real_binary;
  execv(real_binary, argv);
  perror("YAAM: exec Electron");
  return 1;
}
