// SimuWeb: SpringBoard loader / restarter.
//
// launchd runs this from the 600 s loader job. It waits for the harness to
// create /work/display-ready after backboardd logs "simfb: display 1 ...",
// loads the staged SpringBoard plist once, then keeps calling
// `launchctl start com.apple.SpringBoard` every 60 s. `start` is a no-op while
// SpringBoard is running and revives it after a crash, so one boot can make
// several attempts without reloading (and possibly stopping) a live job.
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int exists(const char *p) { return access(p, F_OK) == 0; }

static void logmsg(const char *fmt, ...) {
    char b[256];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(b, sizeof b, fmt, ap);
    va_end(ap);
    if (n > 0)
        write(2, b, (size_t) (n < (int) sizeof b ? n : (int) sizeof b - 1));
}

// Run /bin/launchctl with up to two arguments; return its exit status.
static int launchctl(const char *a, const char *b) {
    static const char *lc = "/Volumes/SystemRoot/runtime/bin/launchctl";
    char *argv[] = { (char *) lc, (char *) a, (char *) b, NULL };
    pid_t pid;
    if (posix_spawn(&pid, lc, NULL, NULL, argv, environ) != 0) {
        logmsg("loadspringboard: spawn %s failed errno=%d\n", a, errno);
        return -1;
    }
    int status = 0;
    if (waitpid(pid, &status, 0) < 0)
        return -1;
    return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

int main(void) {
    const char *ready = "/Volumes/SystemRoot/work/display-ready";
    const char *plist =
        "/Volumes/SystemRoot/work/device-a64/LaunchDaemons-staged/com.apple.SpringBoard.plist";
    logmsg("loadspringboard: start pid=%d ready=%d errno=%d\n",
        getpid(), exists(ready), errno);

    // SpringBoard's FrontBoard scene creation synchronously waits for the
    // display registry that backboardd only populates when it first calls the
    // SimFramebuffer API ("simfb: display"). Starting SpringBoard before that
    // parks its main thread forever. Wait as long as it takes.
    for (int i = 0; i < 86400 && !exists(ready); i++) {
        if (i % 30 == 0) {
            errno = 0;
            logmsg("loadspringboard: wait i=%d work=%d errno=%d\n",
                i, exists("/work/display-ready"), errno);
        }
        sleep(1);
    }
    logmsg("loadspringboard: wait end ready=%d errno=%d\n", exists(ready), errno);
    if (!exists(ready)) {
        logmsg("loadspringboard: timed out waiting for display-ready\n");
        return 0;
    }

    // Let backboardd finish publishing its FrontBoard services after it first
    // calls the SimFramebuffer API.
    sleep(30);

    int rc = launchctl("load", plist);
    logmsg("loadspringboard: load rc=%d\n", rc);
    rc = launchctl("start", "com.apple.SpringBoard");
    if (rc == 3) {
        // Job is not loaded (or was removed): reload, then start again.
        int lrc = launchctl("load", plist);
        int src = launchctl("start", "com.apple.SpringBoard");
        logmsg("loadspringboard: start=3 reload=%d start=%d\n", lrc, src);
    } else {
        logmsg("loadspringboard: start rc=%d\n", rc);
    }
    return 0;
}
