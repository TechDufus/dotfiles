#!/usr/bin/env perl
# Optional live-region renderer for bin/dotfiles. Work in bytes: bash already fitted
# the UTF-8 text, chose the palette (including no color) and laid out both templates.
use strict;
use warnings;
use Time::HiRes qw(setitimer ITIMER_REAL);

my ($width, $fill, $surface, $reset, @shade) = @ARGV;
my @spinner = splice @shade, 6 * $width;  # six levels, bright to dim, then the spinner
my ($target, $end, $tick) = ($fill, 0, 0);
my ($solid, $columns) = ('', 0);
my ($before, $between, $after);
$| = 1;

# Grow the completed part once. The pulse advances half a cell per frame within
# the current stage; the rest of the rule stays dim until that stage is reached.
sub bar {
    $fill += int(($target - $fill + 9) / 10) if $fill < $target;
    my $half = int($fill * $width * 2 / 1000);
    while ($columns < int($half / 2)) {
        $solid .= $shade[$columns++] . '━';
    }
    my $head = $tick % (2 * ($end - $columns + 6));
    my $bar = $solid;
    for my $i ($columns .. $end - 1) {
        my $behind = $head - 2 * ($i - $columns);
        if (($i == $columns && $half % 2) || $behind == 0) {
            $bar .= $shade[$i] . '╾';
        } elsif ($behind > 0 && $behind < 5) {
            $bar .= $shade[$i] . '━';
        } else {
            my $level = $behind >= 5 && $behind < 13 ? int(($behind - 3) / 2) : 5;
            $bar .= $shade[$level * $width + $i] . '─';
        }
    }
    return $bar . $surface . ('─' x ($width - $end)) . $reset;
}

# The pipe can split or coalesce updates. Consume only complete row/footer pairs,
# keeping the newest one. EOF hands the cursor back exactly where paint left it.
my $pending = '';
my $stdin = '';
vec($stdin, fileno(STDIN), 1) = 1;
# Periodic deadlines avoid the timer coalescing of short relative sleeps on macOS.
# The handler only sets a flag: slow terminals drop ticks rather than queueing frames.
my $due = 1;
$SIG{ALRM} = sub { $due = 1 };
setitimer(ITIMER_REAL, 1 / 60, 1 / 60);
while (1) {
    my $ready = $stdin;
    my $count = select($ready, undef, undef, undef);
    die "select: $!" if $count < 0 && !$!{EINTR};
    if ($count > 0) {
        my $n = sysread(STDIN, $pending, 8192, length $pending);
        next if !defined $n && $!{EINTR};
        last unless $n;
        while ($pending =~ s/\A(\d+) (\d+)\n([^\0]*)\0([^\0]*)\0//) {
            my ($goal, $limit, $row, $foot) = ($1, $2, $3, $4);
            print "\033]9;4;1;", int($goal / 10), "\a" if $goal != $target;
            ($target, $end) = ($goal, $limit);
            my ($prefix, $suffix) = split /\x1f/, $row, 2;
            my ($top, $bottom) = split /\x1f/, $foot, 2;
            ($before, $between, $after) = ($prefix, "$suffix\n$top", $bottom);
        }
    }
    next unless $due && defined $before;
    $due = 0;
    my $glyph = $spinner[int($tick / 6) % @spinner];
    my $bar = bar();
    print "\033[?2026h\033[?7l\r$before$glyph$between$bar$after\033[J\033[4A\r\033[?7h\033[?2026l";
    $tick++;
}
