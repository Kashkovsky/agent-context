#include <asm/unistd.h>
#include <errno.h>
#include <fcntl.h>

/* This static launcher has no libc or ELF interpreter. The provider receives the original environment only after exec. */
#if defined(__aarch64__)
__asm__(".global _start\n_start:\nmov x0, sp\nb launch\n");

static long kernel(long number, long a, long b, long c) {
  register long x0 __asm__("x0") = a;
  register long x1 __asm__("x1") = b;
  register long x2 __asm__("x2") = c;
  register long x8 __asm__("x8") = number;
  __asm__ volatile("svc 0" : "+r"(x0) : "r"(x1), "r"(x2), "r"(x8) : "memory");
  return x0;
}
#elif defined(__x86_64__)
__asm__(".global _start\n_start:\nmov %rsp, %rdi\nandq $-16, %rsp\ncall launch\nud2\n");

static long kernel(long number, long a, long b, long c) {
  __asm__ volatile("syscall" : "+a"(number) : "D"(a), "S"(b), "d"(c) : "rcx", "r11", "memory");
  return number;
}
#else
#error Unsupported GNU provider launcher architecture
#endif

enum { cwd_fd = 3, status_fd = 4, release_fd = 5 };

static __attribute__((noreturn)) void stop(void) {
  kernel(__NR_exit_group, 126, 0, 0);
  __builtin_trap();
}

static void report(int result) {
  long written;
  do {
    written = kernel(__NR_write, status_fd, (long)&result, sizeof(result));
  } while (written == -EINTR);
  if (written != sizeof(result)) stop();
}

void __attribute__((used, noreturn)) launch(long *initial_stack) {
  const long argc = *initial_stack;
  char **argv = (char **)(initial_stack + 1);
  if (argc < 2 || argv[1][0] != '/') stop();
  char **environment = argv + argc + 1;

  long result = kernel(__NR_setsid, 0, 0, 0);
  if (result >= 0) result = kernel(__NR_fchdir, cwd_fd, 0, 0);
  if (result >= 0) result = kernel(__NR_fcntl, status_fd, F_SETFD, FD_CLOEXEC);
  if (result < 0) {
    report((int)-result);
    stop();
  }
  if (kernel(__NR_close, cwd_fd, 0, 0) != 0) stop();
  report(0);

  unsigned char release = 0;
  do {
    result = kernel(__NR_read, release_fd, (long)&release, 1);
  } while (result == -EINTR);
  if (result != 1 || release != 1 || kernel(__NR_close, release_fd, 0, 0) != 0) stop();

  result = kernel(__NR_execve, (long)argv[1], (long)(argv + 1), (long)environment);
  report((int)-result);
  stop();
}
