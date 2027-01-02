#!/usr/bin/env bash
# Changes the host's hostname, password or Wi-Fi network for the configurator.
#
# USAGE: host-settings.sh hostname|password|wifi
#
# The new value is read from stdin, after a line with the marker below, so that it doesn't show up in
# the process list or in sudo's log. Whatever comes before the marker is the password for sudo, which
# sudo doesn't read when it doesn't need one.
#
# There is no sudoers entry for this script on purpose: it needs the user's password.

set -euo pipefail
umask 077
export LC_ALL=C

if [ "$EUID" -ne 0 ]; then
	echo "This script must run as root" >&2
	exit 1
fi

while IFS= read -r line; do
	[ "$line" = "--ratos-host-settings--" ] && break
done

set_hosts_entry() {
	local file="$1"
	[ -f "$file" ] || return 0
	if grep -q '^127\.0\.1\.1[[:space:]]' "$file"; then
		sed -i "s/^127\.0\.1\.1[[:space:]].*/127.0.1.1\t${NEW_HOSTNAME}/" "$file"
	else
		printf '127.0.1.1\t%s\n' "$NEW_HOSTNAME" >> "$file"
	fi
}

change_hostname() {
	IFS= read -r NEW_HOSTNAME
	if [[ ! "$NEW_HOSTNAME" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then
		echo "Invalid hostname" >&2
		exit 1
	fi
	hostnamectl set-hostname "$NEW_HOSTNAME"
	set_hosts_entry /etc/hosts
	# cloud-init keeps a changed hostname, but can write the old one to /etc/hosts at every boot.
	set_hosts_entry /etc/cloud/templates/hosts.debian.tmpl
	# Announces <hostname>.local
	systemctl try-restart avahi-daemon.service || true
}

change_password() {
	local password
	IFS= read -r password
	if [ -z "$password" ] || [ -z "${SUDO_USER:-}" ] || [ "$SUDO_USER" = "root" ]; then
		echo "No password or user given" >&2
		exit 1
	fi
	printf '%s:%s\n' "$SUDO_USER" "$password" | chpasswd
}

join_wifi() {
	local dir="/etc/NetworkManager/system-connections" uuid file previous error ssid other
	IFS= read -r uuid
	if [[ ! "$uuid" =~ ^[0-9a-f-]{36}$ ]]; then
		echo "Invalid connection id" >&2
		exit 1
	fi
	file="$dir/ratos-$uuid.nmconnection"
	previous=$(nmcli -t -f UUID,TYPE connection show --active | awk -F: '$2 == "802-11-wireless" { print $1; exit }')

	cat > "$file"
	if command -v rfkill > /dev/null; then
		rfkill unblock wifi || true
	fi
	nmcli radio wifi on
	if ! error=$( (nmcli connection load "$file" && nmcli --wait 45 connection up uuid "$uuid") 2>&1); then
		nmcli connection delete uuid "$uuid" > /dev/null 2>&1 || true
		rm -f "$file"
		if [ -n "$previous" ]; then
			nmcli --wait 45 connection up uuid "$previous" > /dev/null 2>&1 || true
		fi
		echo "$error" >&2
		exit 1
	fi

	# Replace what was saved here earlier for the same network.
	ssid=$(grep '^ssid=' "$file")
	for other in "$dir"/ratos-*.nmconnection; do
		if [ "$other" != "$file" ] && grep -qxF "$ssid" "$other"; then
			nmcli connection delete uuid "$(sed -n 's/^uuid=//p' "$other")" > /dev/null || true
		fi
	done
}

case "${1:-}" in
	hostname) change_hostname ;;
	password) change_password ;;
	wifi) join_wifi ;;
	*)
		echo "Usage: $0 hostname|password|wifi" >&2
		exit 1
		;;
esac
