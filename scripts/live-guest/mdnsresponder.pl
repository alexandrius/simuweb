#!/usr/bin/perl
# Minimal mDNSResponder stand-in for the iOS Simulator guest.
#
# Darwin's libsystem_dnssd (used by URLSession/CFNetwork and other apps)
# sends DNS lookups to /var/run/mDNSResponder using Apple's dnssd IPC v1.
# The guest has no Apple mDNSResponder daemon, so this tiny Perl server answers
# GetAddrInfo (and A/AAAA QueryRecord) by resolving through the Linux guest's
# resolver (NetStack -> Wisp -> internet) and returns ordinary DNS records.
# Only the subset needed for unicast address lookups is implemented.
use strict;
use warnings;
use IO::Socket::UNIX;
use Socket qw(AF_INET AF_INET6 inet_pton);

my $SOCK = $ARGV[0] || '/root/.darling/var/run/mDNSResponder';
my $LOG = $ENV{MDNS_LOG} || '/tmp/mdnsresponder.log';
my $VERSION = 1;
my $OP_CONNECTION = 1;
my $OP_QUERY = 8;
my $OP_GETPROPERTY = 13;
my $OP_ADDRINFO = 15;
my $OP_GETPID = 17;
my $OP_CONNECTION_DELEGATE = 19;
my $OP_CANCEL = 63;
my $F_ADD = 2;
my $F_RETURN_INTERMEDIATES = 0x1000;
my $F_TIMEOUT = 0x10000;
my $ERR_NONE = 0;
my $ERR_NOSUCHNAME = -65538;
my $ERR_NOSUCHRECORD = -65554;
my $IF_INDEX = 2;

sub logmsg {
    open(my $fh, '>>', $LOG) or return;
    print $fh sprintf("%d [%d] %s\n", time(), $$, join(' ', @_));
    close($fh);
}

# Read n bytes with recvmsg(2) so SCM_RIGHTS file descriptors attached to the
# request (the per-operation error socket on a shared connection) are kept.
sub read_msg {
    my ($fh, $n, $fds) = @_;
    my $buf = '';
    while (length($buf) < $n) {
        my $chunk = "\0" x ($n - length($buf));
        my $ctrl = "\0" x 256;
        my $iov = pack('P Q', $chunk, $n - length($buf));
        my $hdr = ("\0" x 16) . pack('P', $iov) . pack('Q', 1)
            . pack('P', $ctrl) . pack('Q', length($ctrl)) . ("\0" x 8);
        my $r = syscall(212, fileno($fh), $hdr, 0); # recvmsg(2), aarch64 Linux
        if ($r < 0) {
            next if $!{EINTR};
            return undef;
        }
        return undef if $r == 0;
        $buf .= substr($chunk, 0, $r);
        my $clen = unpack('Q', substr($hdr, 40, 8));
        $clen = length($ctrl) if $clen > length($ctrl);
        my $off = 0;
        while ($off + 16 <= $clen) {
            my ($len, $level, $type) = unpack('Q l l', substr($ctrl, $off, 16));
            last if $len < 16 || $off + $len > $clen;
            if ($level == 1 && $type == 1) {
                for (my $i = 0; $i + 4 <= $len - 16; $i += 4) {
                    push @$fds, unpack('l', substr($ctrl, $off + 16 + $i, 4));
                }
            }
            my $step = ($len + 7) & ~7;
            $off += $step < 8 ? 8 : $step;
        }
    }
    return $buf;
}

sub reply_error {
    my ($fh, $errfd, $ipc_flags, $err) = @_;
    return if $ipc_flags & 4; # IPC_FLAGS_NOERRSD
    my $msg = pack('N', $err & 0xffffffff);
    if (defined $errfd) {
        if (open(my $efh, '>&=', $errfd)) {
            binmode($efh);
            syswrite($efh, $msg);
            close($efh);
        }
        syscall(57, $errfd) if defined $errfd; # close (aarch64)
    } else {
        syswrite($fh, $msg);
    }
}

sub take_u32 { my ($d, $p) = @_; my $v = unpack('N', substr($$d, $$p, 4)); $$p += 4; return $v; }
sub take_u16 { my ($d, $p) = @_; my $v = unpack('n', substr($$d, $$p, 2)); $$p += 2; return $v; }
sub take_cstr {
    my ($d, $p) = @_;
    my $i = index($$d, "\0", $$p);
    return undef if $i < 0;
    my $s = substr($$d, $$p, $i - $$p);
    $$p = $i + 1;
    return $s;
}

sub dotted { my ($h) = @_; return $h =~ /\.$/ ? $h : "$h."; }

sub resolve_host {
    my ($host) = @_;
    my (@v4, @v6);
    my %seen;
    if (open(my $fh, '-|', '/usr/bin/getent', 'ahosts', $host)) {
        while (my $line = <$fh>) {
            my ($ip) = split(/\s+/, $line);
            next unless defined($ip) && length($ip) && !$seen{$ip}++;
            if ($ip =~ /^\d{1,3}(?:\.\d{1,3}){3}$/) { push @v4, $ip; }
            elsif ($ip =~ /^[0-9A-Fa-f:]+$/ && $ip =~ /:/) { push @v6, $ip; }
        }
        close($fh);
    }
    return (\@v4, \@v6);
}

sub rr {
    my ($name, $type, $class, $rdata, $ttl) = @_;
    return $name . "\0" . pack('n n n', $type, $class, length($rdata)) . $rdata . pack('N', $ttl);
}

sub send_reply {
    my ($fh, $op, $ctx, $flags, $ifindex, $err, $body) = @_;
    my $out = pack('N N N N', $VERSION, 12 + length($body), 0, $op) . $ctx . pack('N', 0)
        . pack('N N N', $flags, $ifindex, $err & 0xffffffff) . $body;
    syswrite($fh, $out);
    logmsg("  reply op=$op len=" . length($out) . " " . unpack('H*', $out)) if $ENV{MDNS_LOG_HEX};
}

sub do_addrinfo {
    my ($fh, $ctx, $flags, $ifindex, $proto, $host) = @_;
    my $iface = $ifindex ? $ifindex : $IF_INDEX;
    my $hostdot = dotted($host);
    my ($v4, $v6) = resolve_host($host);
    my $want4 = ($proto == 0 || ($proto & 1));
    my $want6 = ($proto == 0 || ($proto & 2));
    my $sent = 0;
    if ($want4) {
        for my $ip (@$v4) {
            my $rdata = inet_pton(AF_INET, $ip);
            if (defined $rdata) {
                send_reply($fh, $OP_ADDRINFO + 57, $ctx, $F_ADD, $iface, $ERR_NONE, rr($hostdot, 1, 1, $rdata, 60));
                $sent++;
            }
        }
        if (!$sent && ($flags & ($F_RETURN_INTERMEDIATES | $F_TIMEOUT))) {
            my $err = @$v4 || @$v6 ? $ERR_NOSUCHRECORD : $ERR_NOSUCHNAME;
            send_reply($fh, $OP_ADDRINFO + 57, $ctx, 0, $iface, $err, rr($hostdot, 1, 1, '', 0));
        }
    }
    if ($want6) {
        my $sent6 = 0;
        for my $ip (@$v6) {
            my $rdata = inet_pton(AF_INET6, $ip);
            if (defined $rdata) {
                send_reply($fh, $OP_ADDRINFO + 57, $ctx, $F_ADD, $iface, $ERR_NONE, rr($hostdot, 28, 1, $rdata, 60));
                $sent6++;
            }
        }
        if (!$sent6 && ($flags & ($F_RETURN_INTERMEDIATES | $F_TIMEOUT))) {
            my $err = @$v4 || @$v6 ? $ERR_NOSUCHRECORD : $ERR_NOSUCHNAME;
            send_reply($fh, $OP_ADDRINFO + 57, $ctx, 0, $iface, $err, rr($hostdot, 28, 1, '', 0));
        }
    }
    logmsg("addrinfo $host proto=$proto flags=" . sprintf('0x%x', $flags) . " -> v4=" . scalar(@$v4) . " v6=" . scalar(@$v6));
}

sub do_query {
    my ($fh, $ctx, $flags, $ifindex, $name, $rrtype, $rrclass) = @_;
    my $iface = $ifindex ? $ifindex : $IF_INDEX;
    my $owner = dotted($name);
    my $class = $rrclass || 1;
    my $sent = 0;
    if ($rrtype == 1 || $rrtype == 28) {
        my ($v4, $v6) = resolve_host($name);
        my $list = $rrtype == 1 ? $v4 : $v6;
        for my $ip (@$list) {
            my $rdata = inet_pton($rrtype == 1 ? AF_INET : AF_INET6, $ip);
            if (defined $rdata) {
                send_reply($fh, $OP_QUERY + 60, $ctx, $F_ADD, $iface, $ERR_NONE, rr($owner, $rrtype, $class, $rdata, 60));
                $sent++;
            }
        }
    }
    if (!$sent && ($flags & ($F_RETURN_INTERMEDIATES | $F_TIMEOUT))) {
        my $err = $rrtype == 1 || $rrtype == 28 ? $ERR_NOSUCHNAME : $ERR_NOSUCHRECORD;
        send_reply($fh, $OP_QUERY + 60, $ctx, 0, $iface, $err, rr($owner, $rrtype, $class, '', 0));
    }
    logmsg("query $name type=$rrtype class=$class -> sent=$sent");
}

sub handle_conn {
    my ($conn) = @_;
    binmode($conn);
    my $shared = 0;
    while (1) {
        my @fds;
        my $hdr = read_msg($conn, 28, \@fds);
        last unless defined $hdr;
        my ($ver, $datalen, $ipc_flags, $op) = unpack('N N N N', substr($hdr, 0, 16));
        my $ctx = substr($hdr, 16, 8);
        last if $ver != $VERSION || $datalen > 70000;
        my $data = '';
        if ($datalen > 0) {
            $data = read_msg($conn, $datalen, \@fds);
            last unless defined $data;
        }
        my $errfd = @fds ? shift @fds : undef;
        for my $extra (@fds) { syscall(57, $extra); }
        if ($ENV{MDNS_LOG_HEX}) { logmsg("request op=$op flags=$ipc_flags len=$datalen hdr=" . unpack('H*', $hdr)); }
        if ($op == $OP_CONNECTION || $op == $OP_CONNECTION_DELEGATE) {
            $shared = 1;
            reply_error($conn, $errfd, $ipc_flags, $ERR_NONE);
            next;
        }
        if ($op == $OP_CANCEL) {
            syscall(57, $errfd) if defined $errfd;
            next;
        }
        my $p = 0;
        my $dref = \$data;
        if ($shared && length($data)) {
            my $control = take_cstr($dref, \$p);
            last unless defined $control;
        }
        if ($op == $OP_ADDRINFO) {
            last if $p + 12 > length($data);
            my $flags = take_u32($dref, \$p);
            my $ifindex = take_u32($dref, \$p);
            my $proto = take_u32($dref, \$p);
            my $host = take_cstr($dref, \$p);
            last unless defined $host;
            reply_error($conn, $errfd, $ipc_flags, $ERR_NONE);
            do_addrinfo($conn, $ctx, $flags, $ifindex, $proto, $host);
        } elsif ($op == $OP_QUERY) {
            last if $p + 8 > length($data);
            my $flags = take_u32($dref, \$p);
            my $ifindex = take_u32($dref, \$p);
            my $name = take_cstr($dref, \$p);
            last unless defined $name && $p + 4 <= length($data);
            my $rrtype = take_u16($dref, \$p);
            my $rrclass = take_u16($dref, \$p);
            reply_error($conn, $errfd, $ipc_flags, $ERR_NONE);
            do_query($conn, $ctx, $flags, $ifindex, $name, $rrtype, $rrclass);
        } elsif ($op == $OP_GETPROPERTY) {
            my $prop = take_cstr($dref, \$p);
            $prop = '' unless defined $prop;
            reply_error($conn, $errfd, $ipc_flags, $ERR_NONE);
            if ($prop eq 'DaemonVersion') {
                syswrite($conn, pack('N N', 4, 2881 * 10000 + 1200 + 11));
            } else {
                syswrite($conn, pack('N', 0));
            }
            logmsg("getproperty $prop");
        } elsif ($op == $OP_GETPID) {
            reply_error($conn, $errfd, $ipc_flags, $ERR_NONE);
            syswrite($conn, pack('N', 0));
        } else {
            reply_error($conn, $errfd, $ipc_flags, $ERR_NONE);
            logmsg("unsupported op=$op flags=$ipc_flags len=$datalen");
        }
    }
    close($conn);
}

logmsg("starting on $SOCK");
unlink $SOCK;
my $server = IO::Socket::UNIX->new(Type => SOCK_STREAM, Local => $SOCK, Listen => 64)
    or do { logmsg("bind failed: $!"); exit 1; };
chmod 0666, $SOCK;
$SIG{CHLD} = 'IGNORE';
$SIG{PIPE} = 'IGNORE';
while (my $conn = $server->accept) {
    my $pid = fork();
    if (!defined $pid) { close($conn); next; }
    if ($pid == 0) {
        close($server);
        handle_conn($conn);
        exit 0;
    }
    close($conn);
}
