#!/usr/bin/env bash
# Machine health snapshot. Read-only, no sudo needed, never prints secrets.
# Works on macOS and Linux. Missing tools are skipped, not fatal.
# Usage: check.sh [--deep]   (--deep adds slow checks: pending OS updates)
set -u
DEEP=0; [ "${1:-}" = "--deep" ] && DEEP=1
OS=$(uname -s)
has() { command -v "$1" >/dev/null 2>&1; }
sec() { printf '\n== %s\n' "$1"; }
t() { s=$1; shift; perl -e 'alarm shift; exec @ARGV' "$s" "$@"; }  # portable timeout

sec "host"
uname -srm; hostname
[ "$OS" = Darwin ] && sw_vers 2>/dev/null | paste -sd' ' -
[ -r /etc/os-release ] && . /etc/os-release && echo "$PRETTY_NAME"
uptime

sec "memory"
if [ "$OS" = Darwin ]; then
  sysctl -n hw.memsize | awk '{printf "total %.0f GB\n", $1/1073741824}'
  memory_pressure 2>/dev/null | tail -1
  sysctl -n vm.swapusage
  echo "compressor pages: $(vm_stat | awk '/occupied by compressor/{gsub(/\./,"",$NF);print $NF}')"
else
  free -h; swapon --show 2>/dev/null
  grep -E 'some|full' /proc/pressure/memory 2>/dev/null | sed 's/^/psi /'
fi

sec "top memory (MB, summed by app)"
ps -axo rss=,comm= 2>/dev/null | awk '{r=$1;$1="";n=$0;sub(/^ /,"",n);sub(/\.app\/.*/,"",n);sub(/.*\//,"",n);m[n]+=r} END{for(k in m)printf "%8.0f %s\n",m[k]/1024,k}' | sort -rn | head -12

sec "top cpu"
ps -axo pcpu=,comm= -r 2>/dev/null | head -8 || ps -eo pcpu=,comm= --sort=-pcpu | head -8

sec "disk"
if [ "$OS" = Darwin ]; then df -h / /System/Volumes/Data 2>/dev/null
else df -hT -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null; fi
df -i / 2>/dev/null | tail -1 | awk '{print "inodes / used:", $(NF-1)}'

sec "failed services"
if [ "$OS" = Darwin ]; then
  launchctl list | awk 'NR>1 && $2!="0" && $2!="-" && $3 !~ /^com\.apple\./ {print "exit="$2, $3}'
  launchctl list | awk 'NR>1 && $3 ~ /^com\.apple\./ && $2!="0" && $2!="-" {n++; if($2=="-9")k++} END{printf "apple services not ok: %d (%d killed with -9, usually memory pressure or idle exit)\n",n,k}'
  has brew && brew services list 2>/dev/null | awk 'NR>1 && $2!="started" && $2!="none" {print "brew:",$1,$2}'
else
  has systemctl && systemctl --failed --no-legend --plain 2>/dev/null
  has systemctl && systemctl --user --failed --no-legend --plain 2>/dev/null
fi
if has docker; then
  t 10 docker ps -a --format '{{.Names}} {{.Status}}' 2>/dev/null | grep -Ei 'exited \([1-9]|restarting|unhealthy|dead' | sed 's/^/docker: /'
fi

sec "crashes and errors (last 7 days)"
if [ "$OS" = Darwin ]; then
  find "$HOME/Library/Logs/DiagnosticReports" /Library/Logs/DiagnosticReports -type f -mtime -7 \( -name '*.ips' -o -name '*.crash' \) 2>/dev/null \
    | sed 's#.*/##; s/[-_][0-9].*//' | sort | uniq -c | sort -rn | head -12
else
  has journalctl && journalctl -p err -S -7d --no-pager -q -o cat 2>/dev/null | cut -c1-120 | sort | uniq -c | sort -rn | head -12
  has coredumpctl && coredumpctl list --since=-7d --no-legend 2>/dev/null | tail -5
  dmesg -l err,crit 2>/dev/null | tail -5
fi

sec "security: disk encryption, firewall, OS protections"
if [ "$OS" = Darwin ]; then
  fdesetup status
  /usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate --getstealthmode 2>/dev/null
  csrutil status; spctl --status 2>&1 | sed 's/^/gatekeeper: /'
  launchctl print-disabled system 2>/dev/null | grep -Ei 'screensharing|smbd|sshd|ftp' | sed 's/^[[:space:]]*/sharing: /'
else
  has lsblk && lsblk -o NAME,TYPE,FSTYPE,MOUNTPOINT 2>/dev/null | grep -E 'crypt|LUKS' || echo "no LUKS volumes seen"
  has ufw && ufw status 2>/dev/null | head -1
  has firewall-cmd && firewall-cmd --state 2>/dev/null
  has nft && nft list ruleset 2>/dev/null | grep -c . | sed 's/^/nft rule lines: /'
  [ -r /sys/kernel/security/lsm ] && echo "lsm: $(cat /sys/kernel/security/lsm)"
  has sestatus && sestatus 2>/dev/null | head -1
  has aa-status && aa-status --enabled 2>/dev/null && echo "apparmor enabled"
fi

sec "ssh server config"
for f in /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf; do
  [ -r "$f" ] && grep -EiH '^\s*(PermitRootLogin|PasswordAuthentication|PermitEmptyPasswords|Port)\b' "$f"
done

sec "listening on all interfaces (reachable from network)"
if has lsof; then
  lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1 && $9 !~ /^(127\.|\[::1\])/ {print "tcp",$1,$9}' | sort -u
  lsof -nP -iUDP 2>/dev/null | awk 'NR>1 && $9 !~ /^(127\.|\[::1\])/ && $9 !~ /->/ && $9 !~ /:5353$/ {print "udp",$1,$9}' | sort -u
elif has ss; then
  ss -Htlnp 2>/dev/null | awk '$4 !~ /^(127\.|\[::1\])/ {print "tcp",$4,$6}'
  ss -Hulnp 2>/dev/null | awk '$4 !~ /^(127\.|\[::1\])/ && $4 !~ /:5353$/ {print "udp",$4,$6}'
fi
echo "localhost-only listeners: $( (lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null || ss -Htln 2>/dev/null) | grep -cE '127\.0\.0\.1|\[::1\]')"

sec "wifi (security type only, never passwords)"
if [ "$OS" = Darwin ]; then
  for i in $(networksetup -listallhardwareports 2>/dev/null | awk '/Wi-Fi/{getline;print $2}'); do
    ipconfig getsummary "$i" 2>/dev/null | grep -E '^\s*Security' | sed "s/^ */$i /"
  done
elif has nmcli; then
  nmcli -t -f ACTIVE,SSID,SECURITY dev wifi 2>/dev/null | awk -F: '$1=="yes"{print "active security:",($3==""?"OPEN":$3)}'
  for f in /etc/NetworkManager/system-connections/*; do
    [ -e "$f" ] && perm=$(stat -c %a "$f") && [ "$perm" != 600 ] && echo "WARN saved wifi file readable by others: $f ($perm)"
  done
fi

sec "network"
if [ "$OS" = Darwin ]; then scutil --dns 2>/dev/null | awk '/nameserver/{print $3}' | sort -u | paste -sd' ' - | sed 's/^/dns: /'
else grep -E '^nameserver' /etc/resolv.conf | awk '{print $2}' | paste -sd' ' - | sed 's/^/dns: /'; fi
has tailscale && tailscale status --self=true --peers=false 2>/dev/null | head -1 | sed 's/^/tailscale: /'
ifconfig 2>/dev/null | grep -E '^(utun|wg|tun)' | cut -d: -f1 | paste -sd' ' - | sed 's/^/tunnels: /'
ip -br link 2>/dev/null | awk '$1 ~ /^(wg|tun|tailscale)/{print "tunnel:",$1}'

sec "accounts and logins"
if [ "$OS" = Darwin ]; then
  dscl . list /Users UniqueID | awk '$2>=500{print $1}' | paste -sd' ' - | sed 's/^/users: /'
  dscacheutil -q group -a name admin 2>/dev/null | awk '/users/{$1="";print "admins:"$0}'
  [ "$(defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>/dev/null)" ] && echo "WARN auto-login is on"
else
  awk -F: '$3>=1000 && $3<65000 {print $1}' /etc/passwd | paste -sd' ' - | sed 's/^/users: /'
  getent group sudo wheel 2>/dev/null | cut -d: -f1,4
  awk -F: '$2==""{print "WARN empty password:",$1}' /etc/shadow 2>/dev/null
fi
last -n 5 2>/dev/null | head -5

sec "startup items (autoruns)"
if [ "$OS" = Darwin ]; then
  ls ~/Library/LaunchAgents /Library/LaunchAgents /Library/LaunchDaemons 2>/dev/null | grep -v '^$'
else
  has systemctl && systemctl list-unit-files --state=enabled --no-legend 2>/dev/null | awk '{print $1}' | grep -vE '^(systemd|getty|dbus)' | head -30
  crontab -l 2>/dev/null | grep -v '^#' | sed 's/^/cron: /'
fi

if [ $DEEP = 1 ]; then
  sec "big folders in home (top level, GB)"
  t 90 du -sk "$HOME"/* "$HOME"/.[!.]* 2>/dev/null | sort -rn | head -10 | awk '{printf "%6.1f %s\n",$1/1048576,$2}'
  sec "pending updates"
  if [ "$OS" = Darwin ]; then t 120 softwareupdate -l 2>&1 | grep -E '^\*|Label|No new'
    has brew && brew outdated 2>/dev/null | wc -l | sed 's/^ */brew outdated: /'
  elif has apt; then apt list --upgradable 2>/dev/null | tail -n +2 | wc -l | sed 's/^/apt upgradable: /'
  elif has dnf; then dnf -q check-update 2>/dev/null | grep -c . | sed 's/^/dnf updates: /'; fi
fi
