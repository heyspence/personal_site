// sandbox-exec.c — small Landlock/seccomp wrapper used by the personal
// assistant's run_code tool. It is intentionally dependency-free so the
// zero-dependency chat proxy can build it with the system C compiler.
//
// Usage:
//   sandbox-exec <workdir> <extra-exec-path-or-dash> <command> [args...]
//
// The process is restricted before exec:
//   * Landlock allow-list for the filesystem (system runtime + workdir only)
//   * Landlock TCP network rules (no bind/connect)
//   * seccomp filter that rejects socket()/socketpair() and a handful of
//     dangerous introspection syscalls
//   * rlimits for CPU, address space, file size, open files and processes
//
// This is not a container. It is a pragmatic local sandbox for short-lived
// calculations: code cannot read the repo, the API key, the home directory or
// the network. It can still run CPU/memory-bounded code as the service user,
// so the caller should also enforce a wall-clock timeout and kill the process
// group.

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef __NR_landlock_create_ruleset
#define __NR_landlock_create_ruleset 444
#endif
#ifndef __NR_landlock_add_rule
#define __NR_landlock_add_rule 445
#endif
#ifndef __NR_landlock_restrict_self
#define __NR_landlock_restrict_self 446
#endif

#define FS_READ (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR)
#define FS_EXEC LANDLOCK_ACCESS_FS_EXECUTE
#define FS_WRITE (LANDLOCK_ACCESS_FS_WRITE_FILE | \
                  LANDLOCK_ACCESS_FS_REMOVE_DIR | \
                  LANDLOCK_ACCESS_FS_REMOVE_FILE | \
                  LANDLOCK_ACCESS_FS_MAKE_CHAR | \
                  LANDLOCK_ACCESS_FS_MAKE_DIR | \
                  LANDLOCK_ACCESS_FS_MAKE_REG | \
                  LANDLOCK_ACCESS_FS_MAKE_SOCK | \
                  LANDLOCK_ACCESS_FS_MAKE_FIFO | \
                  LANDLOCK_ACCESS_FS_MAKE_BLOCK | \
                  LANDLOCK_ACCESS_FS_MAKE_SYM | \
                  LANDLOCK_ACCESS_FS_REFER | \
                  LANDLOCK_ACCESS_FS_TRUNCATE)
#define FS_ALL (FS_READ | FS_EXEC | FS_WRITE)

static int landlock_create_ruleset(const struct landlock_ruleset_attr *attr,
                                   size_t size, uint32_t flags) {
    return (int)syscall(__NR_landlock_create_ruleset, attr, size, flags);
}

static int landlock_add_rule(int ruleset_fd, enum landlock_rule_type type,
                             const void *attr, uint32_t flags) {
    return (int)syscall(__NR_landlock_add_rule, ruleset_fd, type, attr, flags);
}

static int landlock_restrict_self(int ruleset_fd, uint32_t flags) {
    return (int)syscall(__NR_landlock_restrict_self, ruleset_fd, flags);
}

static int add_path(int ruleset_fd, const char *path, uint64_t access,
                    int required) {
    struct stat st;
    if (stat(path, &st) != 0) {
        if (required) {
            fprintf(stderr, "sandbox: cannot stat %s: %s\n", path,
                    strerror(errno));
            return -1;
        }
        return 0;
    }

    // A path_beneath rule for a non-directory cannot carry directory-only
    // rights (READ_DIR, REMOVE_DIR, MAKE_*); the kernel rejects it with
    // EINVAL. Keep only the rights that make sense for a file.
    if (!S_ISDIR(st.st_mode)) {
        access &= ~(LANDLOCK_ACCESS_FS_READ_DIR |
                    LANDLOCK_ACCESS_FS_REMOVE_DIR |
                    LANDLOCK_ACCESS_FS_MAKE_CHAR |
                    LANDLOCK_ACCESS_FS_MAKE_DIR |
                    LANDLOCK_ACCESS_FS_MAKE_REG |
                    LANDLOCK_ACCESS_FS_MAKE_SOCK |
                    LANDLOCK_ACCESS_FS_MAKE_FIFO |
                    LANDLOCK_ACCESS_FS_MAKE_BLOCK |
                    LANDLOCK_ACCESS_FS_MAKE_SYM |
                    LANDLOCK_ACCESS_FS_REFER);
    }

    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) {
        if (required) {
            fprintf(stderr, "sandbox: cannot open %s: %s\n", path,
                    strerror(errno));
            return -1;
        }
        return 0;
    }

    struct landlock_path_beneath_attr beneath = {
        .allowed_access = access,
        .parent_fd = fd,
    };
    int rc = landlock_add_rule(ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, &beneath,
                               0);
    if (rc < 0 && (required || getenv("SANDBOX_DEBUG") != NULL)) {
        fprintf(stderr, "sandbox: landlock rule for %s failed: %s\n", path,
                strerror(errno));
    }
    close(fd);
    return rc;
}

// Landlock path rules need the parent directories to be traversable. Grant
// only READ_DIR (listing) on each ancestor, never READ_FILE, so a rule for
// /etc/ssl/openssl.cnf does not expose /etc/letsencrypt or /etc/shadow.
static void add_ancestor_dirs(int ruleset_fd, const char *path) {
    char buffer[4096];
    size_t len = strlen(path);
    if (len >= sizeof(buffer)) return;

    memcpy(buffer, path, len + 1);
    for (;;) {
        char *slash = strrchr(buffer, '/');
        if (slash == NULL) break;
        if (slash == buffer) {
            buffer[1] = '\0';
        } else {
            *slash = '\0';
        }
        add_path(ruleset_fd, buffer, LANDLOCK_ACCESS_FS_READ_DIR, 0);
        if (buffer[0] == '\0' || strcmp(buffer, "/") == 0) break;
    }
}

static void set_limit(int resource, rlim_t value) {
    struct rlimit limit = { .rlim_cur = value, .rlim_max = value };
    if (setrlimit(resource, &limit) != 0) {
        fprintf(stderr, "sandbox: setrlimit(%d) failed: %s\n", resource,
                strerror(errno));
    }
}

static int install_seccomp(void) {
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
                 offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
                 offsetof(struct seccomp_data, nr)),

        // No networking at all. The assistant's web_search/fetch_url tools
        // are the only supported internet path.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 0, 1),
        BPF_STMT(BPF_RET | BPF_K,
                 SECCOMP_RET_ERRNO | (EAFNOSUPPORT & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socketpair, 0, 1),
        BPF_STMT(BPF_RET | BPF_K,
                 SECCOMP_RET_ERRNO | (EAFNOSUPPORT & SECCOMP_RET_DATA)),

        // Keep the sandbox from inspecting or manipulating other processes.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_ptrace, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_process_vm_readv, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_process_vm_writev, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_pidfd_open, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_pidfd_send_signal, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_kcmp, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),

        // Kernel attack-surface reduction for untrusted code.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_bpf, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_perf_event_open, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_userfaultfd, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_setup, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_enter, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_register, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_mount, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_umount2, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_pivot_root, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_chroot, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_setns, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_unshare, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),

        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };

    struct sock_fprog program = {
        .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
        .filter = filter,
    };

    return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

int main(int argc, char **argv) {
    if (argc < 4) {
        fprintf(stderr,
                "usage: sandbox-exec <workdir> <extra-exec-path-or-dash> "
                "<command> [args...]\n");
        return 125;
    }

    const char *workdir = argv[1];
    const char *extra_exec = argv[2];

    int abi = landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 1) {
        fprintf(stderr, "sandbox: landlock unavailable: %s\n", strerror(errno));
        return 125;
    }

    struct landlock_ruleset_attr ruleset_attr;
    memset(&ruleset_attr, 0, sizeof(ruleset_attr));
    ruleset_attr.handled_access_fs = FS_ALL;
    size_t ruleset_size = sizeof(ruleset_attr);

    // Network rules and the net field arrived in ABI 4. The field is at the
    // end of the struct, so older kernels get the shorter prefix.
    if (abi >= 4) {
        ruleset_attr.handled_access_net = LANDLOCK_ACCESS_NET_BIND_TCP |
                                          LANDLOCK_ACCESS_NET_CONNECT_TCP;
    } else {
        ruleset_size = offsetof(struct landlock_ruleset_attr, handled_access_net);
    }

    int ruleset_fd = landlock_create_ruleset(&ruleset_attr, ruleset_size, 0);
    if (ruleset_fd < 0) {
        fprintf(stderr, "sandbox: create ruleset failed: %s\n",
                strerror(errno));
        return 125;
    }

    // Read/execute the system runtime. Everything else is denied by default.
    const char *runtime_paths[] = {
        "/usr", "/lib", "/lib64", "/bin", "/sbin",
        "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d",
        "/etc/alternatives", "/etc/ssl/certs", "/etc/ssl/openssl.cnf",
        "/etc/ca-certificates", "/etc/ca-certificates.conf",
        "/etc/localtime", "/etc/timezone", "/etc/nsswitch.conf",
        "/etc/passwd", "/etc/group", "/etc/hosts", "/etc/resolv.conf",
        "/etc/host.conf", "/etc/gai.conf", "/etc/os-release",
        "/etc/python3.12", "/etc/mime.types",
        "/proc/self", "/proc/thread-self", "/proc/cpuinfo", "/proc/meminfo",
        "/proc/stat", "/proc/self/fd",
        "/sys/devices/system/cpu", "/sys/fs/cgroup",
        "/dev/null", "/dev/zero", "/dev/urandom", "/dev/random", "/dev/tty",
    };
    for (size_t i = 0; i < sizeof(runtime_paths) / sizeof(runtime_paths[0]); i++) {
        add_path(ruleset_fd, runtime_paths[i], FS_READ | FS_EXEC, 0);
        add_ancestor_dirs(ruleset_fd, runtime_paths[i]);
    }

    // The sandbox may read, write and execute inside its own scratch dir.
    if (add_path(ruleset_fd, workdir, FS_ALL, 1) != 0) {
        close(ruleset_fd);
        return 125;
    }

    // The interpreter may live outside /usr (nvm's node, for example). Allow
    // exactly that binary and its immediate bin directory, not the rest of
    // $HOME. Landlock needs the directory rule for path traversal on some
    // kernels even when the file itself has a rule.
    if (strcmp(extra_exec, "-") != 0) {
        add_path(ruleset_fd, extra_exec, FS_READ | FS_EXEC, 0);

        char parent[4096];
        size_t len = strlen(extra_exec);
        if (len < sizeof(parent)) {
            memcpy(parent, extra_exec, len + 1);
            char *slash = strrchr(parent, '/');
            if (slash != NULL && slash != parent) {
                *slash = '\0';
                add_path(ruleset_fd, parent, FS_READ | FS_EXEC, 0);
            }
        }
    }

    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
        fprintf(stderr, "sandbox: no_new_privs failed: %s\n", strerror(errno));
        close(ruleset_fd);
        return 125;
    }

    if (landlock_restrict_self(ruleset_fd, 0) != 0) {
        fprintf(stderr, "sandbox: restrict_self failed: %s\n", strerror(errno));
        close(ruleset_fd);
        return 125;
    }
    close(ruleset_fd);

    if (install_seccomp() != 0) {
        fprintf(stderr, "sandbox: seccomp failed: %s\n", strerror(errno));
        return 125;
    }

    // Best-effort containment if the proxy dies.
    prctl(PR_SET_PDEATHSIG, SIGKILL);
    prctl(PR_SET_DUMPABLE, 0);
    umask(077);

    // Resource limits are intentionally generous enough for a normal
    // interpreter startup, but small enough that a runaway loop is short.
    set_limit(RLIMIT_CPU, 15);
    set_limit(RLIMIT_AS, 1024ULL * 1024ULL * 1024ULL);
    set_limit(RLIMIT_FSIZE, 16ULL * 1024ULL * 1024ULL);
    set_limit(RLIMIT_NOFILE, 256);
    // RLIMIT_NPROC counts every thread already owned by the service user, so
    // a low value breaks Node's thread pool. Keep it high enough for normal
    // interpreters; the wall-clock timeout and process-group kill handle
    // runaway children.
    set_limit(RLIMIT_NPROC, 4096);
    set_limit(RLIMIT_CORE, 0);

    if (chdir(workdir) != 0) {
        fprintf(stderr, "sandbox: chdir failed: %s\n", strerror(errno));
        return 125;
    }

    // Scrub the environment so the child cannot inherit API keys or other
    // service configuration. Python/Node only need a minimal set.
    clearenv();
    setenv("PATH", "/usr/bin:/bin", 1);
    setenv("HOME", workdir, 1);
    setenv("TMPDIR", workdir, 1);
    setenv("LANG", "C.UTF-8", 1);
    setenv("LC_ALL", "C.UTF-8", 1);
    setenv("NO_COLOR", "1", 1);
    setenv("PYTHONDONTWRITEBYTECODE", "1", 1);
    setenv("PYTHONUNBUFFERED", "1", 1);
    setenv("NODE_NO_WARNINGS", "1", 1);

    execv(argv[3], &argv[3]);
    fprintf(stderr, "sandbox: exec failed: %s\n", strerror(errno));
    return 127;
}
