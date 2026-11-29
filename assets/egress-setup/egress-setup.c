/*
 * SPDX-License-Identifier: LicenseRef-PanCode-1.0
 * SPDX-FileCopyrightText: 2026 Anthony Kougkas
 *
 * PanCode's egress setup helper. It runs inside a proxied bwrap launch's own
 * network namespace on the IPC descriptor the host opened (NODE_CHANNEL_FD):
 * binds each loopback port given in argv[1] ("3128[,3129...]"), hands every
 * listening socket to the host over Node's IPC handle protocol, waits for the
 * host's ready, then closes its copies and exits 0. Anything else (a bad port
 * list, no channel, a bind that fails, a short write, a message out of order,
 * a NACK, the host closing the channel, 15 seconds without the host's answer)
 * prints "pancode: egress proxy setup failed: <reason>" and exits 1, which the
 * setup shell in src/core/sandbox/egress/setup.ts turns into 125 without
 * running the command.
 *
 * Wire format (Node's "json" channel, lib/internal/child_process.js): one JSON
 * object per line. A listener goes out as
 *   {"cmd":"NODE_HANDLE","type":"net.Server","msg":{"t":"pancode-egress-listener","port":N}}
 * with the socket in SCM_RIGHTS on the same sendmsg; the host answers
 * {"cmd":"NODE_HANDLE_ACK"} before the next is sent, and once all are served
 * {"t":"pancode-egress-ready"}. tests/extended/egress-setup-helper.test.ts
 * drives this binary against the running Node, so a change to that protocol
 * fails CI.
 *
 * Freestanding: no C runtime, raw Linux syscalls for x86_64 and aarch64.
 * Built by scripts/build-egress-setup.mjs.
 */

typedef unsigned long size_t;

#if defined(__x86_64__)
#define SYS_read 0
#define SYS_write 1
#define SYS_close 3
#define SYS_socket 41
#define SYS_sendmsg 46
#define SYS_bind 49
#define SYS_listen 50
#define SYS_setsockopt 54
#define SYS_clock_gettime 228
#define SYS_exit_group 231
#define SYS_ppoll 271
static long syscall6(long n, long a, long b, long c, long d, long e, long f) {
	register long r10 __asm__("r10") = d;
	register long r8 __asm__("r8") = e;
	register long r9 __asm__("r9") = f;
	long ret;
	__asm__ volatile("syscall"
			 : "=a"(ret)
			 : "a"(n), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8), "r"(r9)
			 : "rcx", "r11", "memory");
	return ret;
}
__asm__(".text\n.global _start\n_start:\n"
	"\txor %rbp, %rbp\n\tmov %rsp, %rdi\n\tand $-16, %rsp\n\tcall start_c\n\thlt\n");
#elif defined(__aarch64__)
#define SYS_read 63
#define SYS_write 64
#define SYS_close 57
#define SYS_socket 198
#define SYS_sendmsg 211
#define SYS_bind 200
#define SYS_listen 201
#define SYS_setsockopt 208
#define SYS_clock_gettime 113
#define SYS_exit_group 94
#define SYS_ppoll 73
static long syscall6(long n, long a, long b, long c, long d, long e, long f) {
	register long x8 __asm__("x8") = n;
	register long x0 __asm__("x0") = a;
	register long x1 __asm__("x1") = b;
	register long x2 __asm__("x2") = c;
	register long x3 __asm__("x3") = d;
	register long x4 __asm__("x4") = e;
	register long x5 __asm__("x5") = f;
	__asm__ volatile("svc 0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5) : "memory");
	return x0;
}
__asm__(".text\n.global _start\n_start:\n"
	"\tmov x29, #0\n\tmov x30, #0\n\tmov x0, sp\n\tand sp, x0, #-16\n\tbl start_c\n\tbrk #0\n");
#else
#error "egress-setup supports x86_64 and aarch64 Linux only"
#endif
#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "egress-setup writes network byte order for a little-endian host"
#endif

#define AF_INET 2
#define SOCK_STREAM 1
#define SOCK_CLOEXEC 02000000
#define SOL_SOCKET 1
#define SO_REUSEADDR 2
#define SCM_RIGHTS 1
#define POLLIN 0x001
#define POLLOUT 0x004
#define POLLNVAL 0x020
#define EBADF 9
#define ENOTSOCK 88
#define CLOCK_MONOTONIC 1
#define EINTR 4
#define EAGAIN 11
#define MSG_NOSIGNAL 0x4000
#define MAX_PORTS 8
#define TIMEOUT_MS 15000
#define LINE_LIMIT 65536

struct sockaddr_in {
	unsigned short sin_family;
	unsigned short sin_port;
	unsigned int sin_addr;
	unsigned char sin_zero[8];
};
struct iovec {
	void *iov_base;
	size_t iov_len;
};
struct msghdr {
	void *msg_name;
	unsigned int msg_namelen;
	struct iovec *msg_iov;
	size_t msg_iovlen;
	void *msg_control;
	size_t msg_controllen;
	int msg_flags;
};
struct cmsghdr {
	size_t cmsg_len;
	int cmsg_level;
	int cmsg_type;
	int fd;
};
struct pollfd {
	int fd;
	short events;
	short revents;
};
struct timespec {
	long tv_sec;
	long tv_nsec;
};

/* The compiler may still emit these for struct initialisation. */
void *memset(void *target, int value, size_t size) {
	unsigned char *at = (unsigned char *)target;
	while (size-- > 0) *at++ = (unsigned char)value;
	return target;
}
void *memcpy(void *target, const void *source, size_t size) {
	unsigned char *to = (unsigned char *)target;
	const unsigned char *from = (const unsigned char *)source;
	while (size-- > 0) *to++ = *from++;
	return target;
}

static int listeners[MAX_PORTS];
static int listener_count;
static char inbox[LINE_LIMIT];
static size_t inbox_used;
static long deadline_ms;

static size_t length(const char *text) {
	size_t size = 0;
	while (text[size] != 0) size++;
	return size;
}

static int same(const char *a, size_t size, const char *b) {
	size_t i = 0;
	for (; i < size; i++)
		if (b[i] == 0 || a[i] != b[i]) return 0;
	return b[i] == 0;
}

static int starts_with(const char *text, const char *prefix) {
	while (*prefix != 0)
		if (*text++ != *prefix++) return 0;
	return 1;
}

static void put(const char *text) {
	size_t size = length(text);
	while (size > 0) {
		long written = syscall6(SYS_write, 2, (long)text, (long)size, 0, 0, 0);
		if (written == -EINTR) continue;
		if (written <= 0) return;
		text += written;
		size -= (size_t)written;
	}
}

static __attribute__((noreturn)) void finish(int code) {
	for (;;) syscall6(SYS_exit_group, code, 0, 0, 0, 0, 0);
}

static __attribute__((noreturn)) void fail(const char *reason, const char *detail) {
	put("pancode: egress proxy setup failed: ");
	put(reason);
	if (detail != 0) put(detail);
	put("\n");
	finish(1);
}

static long now_ms(void) {
	struct timespec now;
	if (syscall6(SYS_clock_gettime, CLOCK_MONOTONIC, (long)&now, 0, 0, 0, 0) != 0) fail("no clock", 0);
	return now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static char *decimal(unsigned long value, char *end) {
	*--end = 0;
	do *--end = (char)('0' + value % 10);
	while ((value /= 10) != 0);
	return end;
}

static const char *errno_name(long code) {
	switch (code) {
	case 98: return "EADDRINUSE";
	case 99: return "EADDRNOTAVAIL";
	case 13: return "EACCES";
	case 97: return "EAFNOSUPPORT";
	case 1: return "EPERM";
	case EBADF: return "EBADF";
	case 32: return "EPIPE";
	case 104: return "ECONNRESET";
	case 24: return "EMFILE";
	case 105: return "ENOBUFS";
	case 12: return "ENOMEM";
	default: return 0;
	}
}

static __attribute__((noreturn)) void fail_errno(const char *what, long result, unsigned port) {
	static char detail[96];
	char number[24];
	char *at = detail;
	const char *name = errno_name(-result);
	const char *code = name != 0 ? name : decimal((unsigned long)-result, number + sizeof number);
	const char *parts[] = {name != 0 ? "" : "errno ", code, " 127.0.0.1:", 0};
	for (int i = 0; parts[i] != 0; i++)
		for (const char *p = parts[i]; *p != 0; p++) *at++ = *p;
	for (const char *p = decimal(port, number + sizeof number); *p != 0; p++) *at++ = *p;
	*at = 0;
	fail(what, detail);
}

static int parse_ports(const char *text, unsigned *ports) {
	int count = 0;
	for (;;) {
		unsigned long value = 0;
		const char *start = text;
		while (*text >= '0' && *text <= '9') {
			value = value * 10 + (unsigned long)(*text - '0');
			if (value > 65535) return -1;
			text++;
		}
		if (text == start || value == 0 || count == MAX_PORTS) return -1;
		ports[count++] = (unsigned)value;
		if (*text == 0) return count;
		if (*text++ != ',') return -1;
	}
}

static void bind_port(unsigned port) {
	long fd = syscall6(SYS_socket, AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0, 0, 0, 0);
	if (fd < 0) fail_errno("socket ", fd, port);
	int on = 1;
	long result = syscall6(SYS_setsockopt, fd, SOL_SOCKET, SO_REUSEADDR, (long)&on, sizeof on, 0);
	if (result < 0) fail_errno("listen ", result, port);
	struct sockaddr_in address;
	memset(&address, 0, sizeof address);
	address.sin_family = AF_INET;
	address.sin_port = (unsigned short)(((port & 0xff) << 8) | (port >> 8));
	address.sin_addr = 0x0100007f; /* 127.0.0.1 in network order */
	result = syscall6(SYS_bind, fd, (long)&address, sizeof address, 0, 0, 0);
	if (result < 0) fail_errno("listen ", result, port);
	/* Node's backlog for a server it creates. */
	result = syscall6(SYS_listen, fd, 511, 0, 0, 0, 0);
	if (result < 0) fail_errno("listen ", result, port);
	listeners[listener_count++] = (int)fd;
}

/* Waits until the channel is ready for `events`, within the setup's deadline. */
static void wait_for(int channel, short events) {
	for (;;) {
		long left = deadline_ms - now_ms();
		if (left <= 0) fail("the host did not take the listener", 0);
		struct timespec wait = {left / 1000, (left % 1000) * 1000000};
		struct pollfd watch = {channel, events, 0};
		long ready = syscall6(SYS_ppoll, (long)&watch, 1, (long)&wait, 0, 0, 0);
		if (ready == -EINTR || ready == 0) continue;
		if (ready < 0 || (watch.revents & POLLNVAL) != 0) fail("no channel to the host", 0);
		return;
	}
}

static void send_listener(int channel, int fd, unsigned port) {
	static char line[160];
	char number[24];
	char *at = line;
	const char *head = "{\"cmd\":\"NODE_HANDLE\",\"type\":\"net.Server\",\"msg\":{\"t\":\"pancode-egress-listener\",\"port\":";
	for (const char *p = head; *p != 0; p++) *at++ = *p;
	for (const char *p = decimal(port, number + sizeof number); *p != 0; p++) *at++ = *p;
	*at++ = '}';
	*at++ = '}';
	*at++ = '\n';
	struct iovec part = {line, (size_t)(at - line)};
	struct cmsghdr control;
	memset(&control, 0, sizeof control);
	/* CMSG_LEN(sizeof(int)): the padded size would pass a second, stray descriptor. */
	control.cmsg_len = 2 * sizeof(size_t) + sizeof(int);
	control.cmsg_level = SOL_SOCKET;
	control.cmsg_type = SCM_RIGHTS;
	control.fd = fd;
	struct msghdr message;
	memset(&message, 0, sizeof message);
	message.msg_iov = &part;
	message.msg_iovlen = 1;
	message.msg_control = &control;
	message.msg_controllen = sizeof control;
	for (;;) {
		long sent = syscall6(SYS_sendmsg, channel, (long)&message, MSG_NOSIGNAL, 0, 0, 0);
		if (sent == -EINTR) continue;
		if (sent == -EAGAIN) {
			wait_for(channel, POLLOUT);
			continue;
		}
		if (sent == -EBADF || sent == -ENOTSOCK) fail("no channel to the host", 0);
		if (sent < 0) fail("the host closed the channel", 0);
		if ((size_t)sent != part.iov_len) fail("a short write to the host", 0);
		return;
	}
}

/* Reads the next whole line from the host; 0 means the host closed the channel. */
static int next_line(int channel, char **line, size_t *size) {
	for (;;) {
		for (size_t i = 0; i < inbox_used; i++) {
			if (inbox[i] != '\n') continue;
			static char current[LINE_LIMIT];
			memcpy(current, inbox, i);
			size_t rest = inbox_used - i - 1;
			for (size_t j = 0; j < rest; j++) inbox[j] = inbox[i + 1 + j];
			inbox_used = rest;
			*line = current;
			*size = i;
			return 1;
		}
		if (inbox_used == LINE_LIMIT) fail("the host sent an oversized message", 0);
		wait_for(channel, POLLIN);
		long got = syscall6(SYS_read, channel, (long)(inbox + inbox_used), (long)(LINE_LIMIT - inbox_used), 0, 0, 0);
		if (got == -EINTR || got == -EAGAIN) continue;
		if (got == -EBADF) fail("no channel to the host", 0);
		if (got <= 0) return 0;
		inbox_used += (size_t)got;
	}
}

/* The host's next message must be exactly `wanted`; anything else fails the setup. */
static void expect(int channel, const char *wanted) {
	char *line;
	size_t size;
	if (!next_line(channel, &line, &size)) fail("the host closed the channel", 0);
	if (same(line, size, wanted)) return;
	if (same(line, size, "{\"cmd\":\"NODE_HANDLE_NACK\"}")) fail("the host did not take the listener", 0);
	fail("the host sent an unexpected message", 0);
}

static const char *env_value(char **envp, const char *name) {
	for (; *envp != 0; envp++)
		if (starts_with(*envp, name)) return *envp + length(name);
	return 0;
}

static int parse_fd(const char *text) {
	long value = 0;
	if (text == 0 || *text == 0) return -1;
	for (; *text != 0; text++) {
		if (*text < '0' || *text > '9') return -1;
		value = value * 10 + (*text - '0');
		if (value > 1048576) return -1;
	}
	return (int)value;
}

__attribute__((used)) void start_c(long *stack) {
	long argc = stack[0];
	char **argv = (char **)(stack + 1);
	char **envp = argv + argc + 1;
	deadline_ms = now_ms() + TIMEOUT_MS;
	unsigned ports[MAX_PORTS];
	int count = argc == 2 ? parse_ports(argv[1], ports) : -1;
	if (count <= 0) fail("bad port list", 0);
	int channel = parse_fd(env_value(envp, "NODE_CHANNEL_FD="));
	if (channel < 0) fail("no channel to the host", 0);
	const char *mode = env_value(envp, "NODE_CHANNEL_SERIALIZATION_MODE=");
	if (mode != 0 && *mode != 0 && !same(mode, length(mode), "json")) fail("the host's channel is not json", 0);
	for (int i = 0; i < count; i++) bind_port(ports[i]);
	for (int i = 0; i < count; i++) {
		send_listener(channel, listeners[i], ports[i]);
		expect(channel, "{\"cmd\":\"NODE_HANDLE_ACK\"}");
	}
	expect(channel, "{\"t\":\"pancode-egress-ready\"}");
	for (int i = 0; i < listener_count; i++) syscall6(SYS_close, listeners[i], 0, 0, 0, 0, 0);
	finish(0);
}
