/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Ask the macOS kernel what a running process's sandbox allows, instead of
// trusting prefs. For each pid: is it sandboxed at all, and may it read a few
// paths (home dir, ~/Documents, /etc/hosts)?
//
//   clang -o sandbox-check sandbox-check.c && ./sandbox-check <pid>...
//
// sandbox_check() is a private libsystem_sandbox call (used by Apple tools and
// by Firefox's own sandbox tests); it is fine for a test tool.

#include <stdio.h>
#include <stdlib.h>
#include <sys/types.h>

enum sandbox_filter_type { SANDBOX_FILTER_NONE = 0, SANDBOX_FILTER_PATH = 1 };
extern int sandbox_check(pid_t pid, const char* operation,
                         enum sandbox_filter_type type, ...);

static const char* verdict(int denied) { return denied ? "denied" : "ALLOWED"; }

int main(int argc, char** argv) {
  const char* home = getenv("HOME");
  char documents[1024];
  snprintf(documents, sizeof documents, "%s/Documents", home);
  const char* paths[] = {home, documents, "/etc/hosts"};

  for (int i = 1; i < argc; i++) {
    pid_t pid = (pid_t)atoi(argv[i]);
    int sandboxed = sandbox_check(pid, NULL, SANDBOX_FILTER_NONE);
    printf("pid %d: %s\n", pid, sandboxed ? "sandboxed" : "NOT SANDBOXED");
    for (size_t p = 0; p < sizeof paths / sizeof *paths; p++) {
      int denied = sandbox_check(pid, "file-read-data", SANDBOX_FILTER_PATH,
                                 paths[p]);
      printf("  file-read-data %-40s %s\n", paths[p], verdict(denied));
    }
    int netDenied = sandbox_check(pid, "network-outbound", SANDBOX_FILTER_NONE);
    printf("  network-outbound %38s %s\n", "", verdict(netDenied));
  }
  return 0;
}
