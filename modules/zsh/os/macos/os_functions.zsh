#!/usr/bin/env zsh

alias update='brew update && brew upgrade && brew cleanup'

# Re-enumerate attached USB CCID smartcard readers (SIP blocks launchctl kickstart
# on usbsmartcardreaderd/ctkd) and restart Brave so Chromium drops cached negative
# TLS client-certificate state (SSLClientAuthCache).
cac-reset() {
  emulate -L zsh
  setopt pipefail

  local restart_brave=1
  while (( $# )); do
    case "$1" in
      --no-brave|-n)
        restart_brave=0
        ;;
      -h|--help)
        print -r -- "Usage: cac-reset [--no-brave|-n]"
        return 0
        ;;
      *)
        print -u2 -r -- "cac-reset: unknown option: $1"
        print -u2 -r -- "Usage: cac-reset [--no-brave|-n]"
        return 2
        ;;
    esac
    shift
  done

  if ! command -v clang >/dev/null 2>&1; then
    print -u2 -r -- "cac-reset: clang not found (install Xcode Command Line Tools)"
    return 1
  fi

  local tmp_dir bin
  tmp_dir="$(command mktemp -d "${TMPDIR:-/tmp}/cac-reset.XXXXXX")" || return 1
  bin="$tmp_dir/ccid-reset"

  {
    command clang -x c - -Wall -Wextra -framework IOKit -framework CoreFoundation -o "$bin" <<'EOF' || return 1
#include <stdint.h>
#include <stdio.h>
#include <IOKit/IOKitLib.h>
#include <IOKit/IOCFPlugIn.h>
#include <IOKit/usb/IOUSBLib.h>
#include <CoreFoundation/CoreFoundation.h>

static int has_ccid_class(io_service_t svc) {
    CFTypeRef val = IORegistryEntryCreateCFProperty(svc, CFSTR("bInterfaceClass"), kCFAllocatorDefault, 0);
    if (!val) return 0;
    int cls = 0;
    if (CFGetTypeID(val) == CFNumberGetTypeID()) CFNumberGetValue((CFNumberRef)val, kCFNumberIntType, &cls);
    CFRelease(val);
    return cls == 11; // USB CCID (Smart Card)
}

static void get_product_name(io_service_t dev, char *buf, size_t size) {
    buf[0] = '\0';
    CFTypeRef val = IORegistryEntryCreateCFProperty(dev, CFSTR("USB Product Name"), kCFAllocatorDefault, 0);
    if (!val) return;
    if (CFGetTypeID(val) == CFStringGetTypeID())
        CFStringGetCString((CFStringRef)val, buf, (CFIndex)size, kCFStringEncodingUTF8);
    CFRelease(val);
}

int main(void) {
    io_iterator_t iter = 0;
    if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching(kIOUSBInterfaceClassName), &iter) != KERN_SUCCESS)
        return 1;

    uint64_t seen[16];
    size_t seen_count = 0;
    int found = 0, reset_ok = 0, reset_err = 0;

    io_service_t iface;
    while ((iface = IOIteratorNext(iter)) != 0) {
        if (!has_ccid_class(iface)) { IOObjectRelease(iface); continue; }
        io_service_t dev = 0;
        kern_return_t kr = IORegistryEntryGetParentEntry(iface, kIOServicePlane, &dev);
        IOObjectRelease(iface);
        if (kr != KERN_SUCCESS || !dev) continue;

        uint64_t entry_id = 0;
        if (IORegistryEntryGetRegistryEntryID(dev, &entry_id) == KERN_SUCCESS) {
            int dup = 0;
            for (size_t i = 0; i < seen_count; i++) {
                if (seen[i] == entry_id) { dup = 1; break; }
            }
            if (dup) { IOObjectRelease(dev); continue; }
            if (seen_count < sizeof(seen) / sizeof(seen[0])) seen[seen_count++] = entry_id;
        }

        IOCFPlugInInterface **plug = NULL;
        SInt32 score = 0;
        if (IOCreatePlugInInterfaceForService(dev, kIOUSBDeviceUserClientTypeID, kIOCFPlugInInterfaceID, &plug, &score) == KERN_SUCCESS && plug) {
            IOUSBDeviceInterface187 **usb = NULL;
            if ((*plug)->QueryInterface(plug, CFUUIDGetUUIDBytes(kIOUSBDeviceInterfaceID187), (LPVOID *)&usb) == 0 && usb) {
                UInt16 vid = 0, pid = 0;
                char name[128];
                (*usb)->GetDeviceVendor(usb, &vid);
                (*usb)->GetDeviceProduct(usb, &pid);
                get_product_name(dev, name, sizeof(name));
                found++;
                if (name[0])
                    printf("Resetting CCID reader %s (0x%04x:0x%04x)...\n", name, vid, pid);
                else
                    printf("Resetting CCID reader 0x%04x:0x%04x...\n", vid, pid);

                kr = (*usb)->USBDeviceOpenSeize(usb);
                if (kr != KERN_SUCCESS) kr = (*usb)->USBDeviceOpen(usb);
                if (kr == KERN_SUCCESS) {
                    kr = (*usb)->USBDeviceReEnumerate(usb, 0);
                    (*usb)->USBDeviceClose(usb);
                }
                if (kr == KERN_SUCCESS) {
                    reset_ok++;
                } else {
                    reset_err++;
                    fprintf(stderr, "cac-reset: USBDeviceReEnumerate failed for 0x%04x:0x%04x (0x%x)\n", vid, pid, kr);
                }
                (*usb)->Release(usb);
            }
            (*plug)->Release(plug);
        }
        IOObjectRelease(dev);
    }
    IOObjectRelease(iter);
    if (!found) {
        fprintf(stderr, "cac-reset: no USB CCID smartcard reader found\n");
        return 2;
    }
    return (reset_ok > 0 && reset_err == 0) ? 0 : 1;
}
EOF

    command sudo -- "$bin" || return $?
  } always {
    [[ -n "$tmp_dir" ]] && command rm -rf -- "$tmp_dir"
  }

  # Let USB teardown start before polling so we don't match a stale token handle.
  command sleep 0.5

  local cards=""
  local attempt
  for (( attempt = 1; attempt <= 16; attempt++ )); do
    if cards="$(command security list-smartcards 2>/dev/null)" \
      && [[ -n "$cards" && "$cards" != *"No smartcards found"* ]]; then
      print -r -- "CAC mounted:"
      print -r -- "$cards"
      break
    fi
    cards=""
    command sleep 0.5
  done

  if [[ -z "$cards" ]]; then
    print -u2 -r -- "cac-reset: no smartcard mounted after USB reset — reseat the CAC physically"
    return 1
  fi

  if (( restart_brave )); then
    if command pgrep -x "Brave Browser" >/dev/null 2>&1; then
      print -r -- "Restarting Brave Browser to clear cached TLS client-cert state..."
      command osascript -e 'tell application "Brave Browser" to quit' >/dev/null || return 1
      for (( attempt = 1; attempt <= 20; attempt++ )); do
        command pgrep -x "Brave Browser" >/dev/null 2>&1 || break
        command sleep 0.25
      done
      if command pgrep -x "Brave Browser" >/dev/null 2>&1; then
        print -u2 -r -- "cac-reset: Brave Browser did not quit within 5s — quit and reopen it manually"
        return 1
      fi
      command open -a "Brave Browser"
    else
      print -r -- "Brave Browser is not running; skipping restart."
    fi
  fi
}
