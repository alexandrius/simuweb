use strict; use warnings; use Fcntl qw(O_RDWR);
my $orig = pack("H*", "2158204e22e4004f03e4006f04e4006f4494816e0058204e4394806e6028a06e8068a06e00b8f15e0000669e");
my $new = pack("H*", "0058204e2158204e0084214e0038306e003c020e1f2003d51f2003d51f2003d51f2003d51f2003d51f2003d5");
for my $pid (@ARGV) {
  my $maps; my $base;
  sysopen($maps, "/proc/$pid/maps", 0) or next;
  while (my $line = <$maps>) {
    if ($line =~ /^([0-9a-f]+)-[0-9a-f]+ r--p 00000000 .*\/dyld_sim_shared_cache_arm64$/) { $base = hex($1); last; }
  }
  close $maps;
  if (!$base) { print "udot pid=$pid no-base\n"; next; }
  my $f;
  if (!sysopen($f, "/proc/$pid/mem", O_RDWR)) { print "udot pid=$pid open=$!\n"; next; }
  binmode($f);
  sysseek($f, $base + 0x4b426ac, 0); my $old=''; sysread($f, $old, 44);
  if ($old eq $new) { print "udot pid=$pid already\n"; }
  elsif ($old eq $orig) {
    sysseek($f, $base + 0x4b426ac, 0); my $w = syswrite($f, $new, 44);
    sysseek($f, $base + 0x4b426ac, 0); my $chk=''; sysread($f, $chk, 44);
    print "udot pid=$pid wrote=" . (defined $w?$w:"undef") . " match=" . ($chk eq $new?1:0) . "\n";
  } else { print "udot pid=$pid unexpected\n"; }
  close $f;
}
