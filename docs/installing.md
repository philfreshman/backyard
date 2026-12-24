# Installing the app

> **There is no download for Windows and Linux for now.** Both are on hold until Backyard is officially
> released. What this page says about them is for the time after that.

The downloads for Mac are in [getting started](getting-started.md#1-install-the-desktop-app-and-link-a-repository).
Every system also needs a [container engine](setup-guide.md#container-engine).

## Mac

Open the file and drag Backyard to Applications. Apple menu › **About This Mac** shows whether you
have Apple silicon or Intel.

## Windows

You need Windows 11, or Windows 10 version 22H2, on an Intel or AMD processor (x64). The installer
needs no administrator. It puts the app into your own user account, in `%LOCALAPPDATA%\Backyard`.
Docker Desktop can need a newer Windows 11 than the app does; its
[own page](https://docs.docker.com/desktop/setup/install/windows-install/) says which.

The app shows its window with Microsoft's WebView2. Windows 11 and an up-to-date Windows 10 have it.
If it is missing, the installer downloads it from Microsoft.

There is no download for Windows on ARM. Windows 11 can run the x64 app there, but nobody has tried it.

### The warning from Windows

The installer isn't signed with a certificate that Windows knows, so Windows can't tell who made it.
It shows **Windows protected your PC**. The browser may warn too, and ask whether to keep the file.

1. [Check the download](#check-a-download) first.
2. Choose **More info**, then **Run anyway**.

Expect this for every version that you download by hand. On some computers there is no
**Run anyway**: a company can turn it off, and **Smart App Control** in Windows 11 blocks such
programs completely. Don't turn off Smart App Control only for Backyard: that weakens the whole
computer. The app can't be installed there for now.

## Linux

You need an Intel or AMD processor (x86-64) and one of these, or something newer:

| Download | Systems                                                    |
| -------- | ---------------------------------------------------------- |
| .deb     | Ubuntu 24.04, Debian 13                                    |
| AppImage | Ubuntu 24.04, Debian 13, Fedora 40, and others of that age |

We build and test for glibc 2.39, the system's basic library. `ldd --version` shows yours. On Ubuntu
22.04 and Debian 12 the AppImage doesn't start. The .deb did when we tried it, but we don't test it there
and a later version may stop working. There is no download for ARM.

**The .deb** opens links from the browser right after installing:

```sh
sudo apt install ./Backyard-linux-x64.deb
```

**The AppImage** is a single file that needs no installing. Put it into a folder where it can stay,
because links from the browser lead to that place, and start it from there:

```sh
chmod +x Backyard-linux-x64.AppImage
./Backyard-linux-x64.AppImage
```

If it says that it can't mount itself, install FUSE (`sudo apt install fuse3`).

Some things are different from one Linux desktop to another:

- **A password store.** The app keeps its key in the desktop's own one, such as GNOME Keyring or
  KWallet, and doesn't start without it. Most desktops have one. A small window manager may not; install
  `gnome-keyring` there.
- **The tray icon.** GNOME shows tray icons only with an extension; Ubuntu comes with it. Without
  one, start Backyard again to get the window back: the running app comes to the front.
- **Links from the browser.** Linking a repository ends with a link that opens the app. With only a window
  manager and no desktop such as GNOME or KDE, that can fail for an AppImage whose name or folder has a
  space or a special character. Rename or move it, and start it once from there.

## Check a download

GitHub calculates a checksum (SHA-256) of every file when it is uploaded. If yours has the same one,
you have the file that the project published.

1. Calculate it for your file:

   ```powershell
   Get-FileHash Backyard-windows-x64-setup.exe    # Windows, in PowerShell
   ```

   ```sh
   sha256sum Backyard-linux-x64.AppImage          # Linux
   shasum -a 256 Backyard-mac-apple-silicon.dmg   # Mac
   ```

2. Compare it with the one next to the file on the
   [release page](https://github.com/philfreshman/backyard/releases/latest), below **Assets**.
   Capital letters make no difference.

This doesn't help if somebody took over the project's GitHub account. Only a certificate would show
that, which the Mac download has.

## Updates

| Installed with                                          | New versions                                              |
| ------------------------------------------------------- | --------------------------------------------------------- |
| Mac, Windows installer, AppImage                        | The app [installs them itself](updates.md)                |
| .deb                                                    | The app tells you; download and install the new .deb      |
| Any of them, in a folder that your account can't change | Mac: asks for an administrator. Others: the app tells you |

**Before you install a version by hand, wait until no job is running.** Backyard has to end for it, and a
running job ends with it. The installer for Windows only asks whether it may close Backyard, not whether
a job is running. Updates that the app installs itself wait for jobs.

## Uninstall

- **Mac:** quit Backyard and move it to the Trash.
- **Windows:** Settings › Apps › Installed apps › Backyard › Uninstall.
- **.deb:** `sudo apt remove backyard`.
- **AppImage:** quit Backyard and delete the file.

Unlink your repositories on the dashboard before that. Their runs go to GitHub either way.
