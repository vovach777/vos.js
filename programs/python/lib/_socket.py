"""The module _socket of a machine without a network: `import socket` works, and with it everything that only
wants its names or its errors.  A socket itself cannot be made: OSError."""
import errno as _errno

# The numbers of Linux, as in sys.platform.
_NAMES = dict(
    AF="""UNSPEC:0 UNIX:1 INET:2 INET6:10""",
    SOCK="""STREAM:1 DGRAM:2 RAW:3 RDM:4 SEQPACKET:5 CLOEXEC:524288 NONBLOCK:2048""",
    SHUT="""RD:0 WR:1 RDWR:2""",
    AI="""PASSIVE:1 CANONNAME:2 NUMERICHOST:4 V4MAPPED:8 ALL:16 ADDRCONFIG:32 NUMERICSERV:1024""",
    NI="""NUMERICHOST:1 NUMERICSERV:2 NOFQDN:4 NAMEREQD:8 DGRAM:16 MAXHOST:1025 MAXSERV:32""",
    EAI="""BADFLAGS:-1 NONAME:-2 AGAIN:-3 FAIL:-4 NODATA:-5 FAMILY:-6 SOCKTYPE:-7 SERVICE:-8 ADDRFAMILY:-9 MEMORY:-10
       SYSTEM:-11 OVERFLOW:-12""",
    MSG="""OOB:1 PEEK:2 DONTROUTE:4 CTRUNC:8 TRUNC:32 DONTWAIT:64 EOR:128 WAITALL:256 NOSIGNAL:16384 ERRQUEUE:8192
       CMSG_CLOEXEC:1073741824""",
    SOL="""SOCKET:1 IP:0 TCP:6 UDP:17""",
    SO="""DEBUG:1 REUSEADDR:2 TYPE:3 ERROR:4 DONTROUTE:5 BROADCAST:6 SNDBUF:7 RCVBUF:8 KEEPALIVE:9 OOBINLINE:10
       PRIORITY:12 LINGER:13 REUSEPORT:15 RCVLOWAT:18 SNDLOWAT:19 RCVTIMEO:20 SNDTIMEO:21 ACCEPTCONN:30 PROTOCOL:38
       DOMAIN:39""",
    SCM="""RIGHTS:1""",
    IPPROTO="""IP:0 ICMP:1 TCP:6 UDP:17 IPV6:41 ICMPV6:58 RAW:255""",
    TCP="""NODELAY:1 MAXSEG:2 CORK:3 KEEPIDLE:4 KEEPINTVL:5 KEEPCNT:6 QUICKACK:12 FASTOPEN:23 USER_TIMEOUT:18""",
    IP="""TOS:1 TTL:2 MULTICAST_IF:32 MULTICAST_TTL:33 MULTICAST_LOOP:34 ADD_MEMBERSHIP:35 DROP_MEMBERSHIP:36""",
    IPV6="""V6ONLY:26 MULTICAST_IF:17 MULTICAST_HOPS:18 MULTICAST_LOOP:19 JOIN_GROUP:20 LEAVE_GROUP:21""",
    INADDR="""ANY:0 BROADCAST:4294967295 LOOPBACK:2130706433 NONE:4294967295""",
)
for _p, _s in _NAMES.items():
    for _n in _s.split():
        _n, _v = _n.split(":")
        globals()[_p + "_" + _n] = int(_v)
SOMAXCONN = 4096
has_ipv6 = False

error = OSError
timeout = TimeoutError


class herror(OSError):
    pass


class gaierror(OSError):
    pass


herror.__module__ = gaierror.__module__ = "socket"
_WHY = "there is no network in vos.js"


def _no_socket(*args, **kwargs):
    raise OSError(_errno.EAFNOSUPPORT, _WHY)


def _no_name(*args, **kwargs):
    raise gaierror(EAI_FAIL, _WHY)


class socket:
    __slots__ = ()          # socket.socket brings its own __weakref__

    def __init__(self, family=-1, type=-1, proto=-1, fileno=None):
        _no_socket()

    family = type = proto = timeout = property(_no_socket)
    accept = _accept = bind = close = connect = connect_ex = detach = fileno = getpeername = getsockname = getsockopt = _no_socket
    getblocking = gettimeout = listen = recv = recv_into = recvfrom = recvfrom_into = recvmsg = recvmsg_into = _no_socket
    send = sendall = sendmsg = sendto = setblocking = setsockopt = settimeout = shutdown = _no_socket


SocketType = socket
socketpair = dup = close = CMSG_LEN = CMSG_SPACE = sethostname = _no_socket
if_nameindex = if_nametoindex = if_indextoname = getservbyname = getservbyport = getprotobyname = _no_socket
getaddrinfo = gethostbyname = gethostbyname_ex = gethostbyaddr = getnameinfo = _no_name
_default_timeout = None


def getdefaulttimeout():
    return _default_timeout


def setdefaulttimeout(t):
    global _default_timeout
    _default_timeout = None if t is None else float(t)


def gethostname():
    import os
    return os.uname().nodename


def htons(x):
    return int.from_bytes(x.to_bytes(2, "little"), "big")


def htonl(x):
    return int.from_bytes(x.to_bytes(4, "little"), "big")


ntohs, ntohl = htons, htonl


def inet_pton(family, text):
    import ipaddress
    try:
        return (ipaddress.IPv6Address if family == AF_INET6 else ipaddress.IPv4Address)(text).packed
    except ValueError:
        raise OSError("illegal IP address string passed to inet_pton") from None


def inet_ntop(family, packed):
    import ipaddress
    if len(packed) != (16 if family == AF_INET6 else 4):
        raise ValueError("invalid length of packed IP address string")
    return str((ipaddress.IPv6Address if family == AF_INET6 else ipaddress.IPv4Address)(bytes(packed)))


def inet_aton(text):
    try:
        return inet_pton(AF_INET, text)
    except OSError:
        raise OSError("illegal IP address string passed to inet_aton") from None


def inet_ntoa(packed):
    if len(packed) != 4:
        raise OSError("packed IP wrong length")
    return inet_ntop(AF_INET, packed)


__all__ = [_n for _n in list(globals()) if not _n.startswith("_")]
