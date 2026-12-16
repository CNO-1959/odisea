# Odisea

Plan a trip day by day: calendar, activities, stays, attachments, and export to Markdown and PDF.
Plain HTML and JavaScript, no build step and no packages to install.

## Start

Double-click `Odisea.bat`. It starts the app and opens it in your default browser; close its window to stop. Or start it by hand:

```powershell
python serve.py
```

Open http://localhost:8440 in Chrome or Edge and choose a folder, for example a new folder inside your Dropbox.
`http://localhost:8440/?demo` opens a sample trip that stays in the browser and touches no folder.

Started this way, the server only delivers the app's files and the browser reads and writes the trips itself. To use the app from a phone or laptop too, run it in server mode (below). After the first visit the page also opens when the server is not running.

## Where trips are stored

```
<your folder>/
  trips/2027-05-lisbon/
    trip.json          everything about the trip except its files
    attachments/       tickets, bookings, photos (up to 10 MB each; blanks in names become _)
    exports/           the latest Markdown export
    conflicts/         versions you did not choose after editing on two devices
  .trash/              deleted trips and attachments
```

Three ways to reach that folder, with the same files in all of them:

| | Local folder | Server mode | Dropbox sign-in |
| --- | --- | --- | --- |
| For | Chrome or Edge on this computer | Phone, laptop and this computer | Devices that cannot reach the server |
| Needs | Nothing | This computer on, and Tailscale on the other devices | A Dropbox app key (below) and HTTPS hosting |
| Files are written by | The browser | `serve.py` | The browser, through Dropbox's API |

## Server mode: phone and laptop through Tailscale

`serve.py --root <folder>` reads and writes the trips itself, so every browser that reaches it shows the same trips. It listens on this computer only; Tailscale passes on requests from your own devices over HTTPS.

1. Close Odisea's window if it is open. In an administrator PowerShell, in this folder, with the folder that contains (or will contain) `trips`:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install_task.ps1 -Root "D:\Dropbox\My_Trips" -AtStartup
   ```

   This creates the task "Odisea server", which starts with the computer. Without `-AtStartup` it starts at sign-in and needs no administrator.
2. Once, publish it on its own port. Other `tailscale serve` addresses on this computer stay as they are:

   ```powershell
   tailscale serve --bg --https=8443 http://127.0.0.1:8440
   ```

3. Open `https://<computer>.<tailnet>.ts.net:8443` on each device. On a phone, add it to the home screen.

Anyone who can use your Tailscale network can open the app; it has no password of its own.

| To | Run |
| --- | --- |
| Restart after changing `serve.py` (changes in `app/` only need a page reload) | `Stop-ScheduledTask 'Odisea server'; Start-ScheduledTask 'Odisea server'` |
| Use another folder | `install_task.ps1` again with the new `-Root` |
| See what is published | `tailscale serve status` |
| Stop publishing | `tailscale serve --https=8443 off` |
| Remove the task | `install_task.ps1 -Uninstall` |

Messages go to `server.log`. Do not use `tailscale serve reset`: it also removes the addresses of other apps.

## Turn on Dropbox sign-in (not needed with server mode)

1. At https://www.dropbox.com/developers/apps create an app: "Scoped access", then "App folder", with any name.
2. On its Permissions tab tick `files.metadata.read`, `files.content.read` and `files.content.write`, and press Submit.
3. On its Settings tab add the redirect URI `http://localhost:8440/`, and later the address of the hosted page. They must match exactly, including the final `/`.
4. Copy the "App key" into `app/config.js`. It is not a secret. Do not copy the "App secret" anywhere.

Dropbox then creates `Apps/<app name>` in your Dropbox. On the computer, choose that folder as the local folder so both ways show the same trips. If you started in another folder, move its `trips` folder there.

For the phone, put the contents of `app/` on any static HTTPS host, such as GitHub Pages. The page holds no trips.

## Saving, offline and conflicts

- Every change is saved as soon as you press Save in a panel. The text at the top right shows the state; click it for storage options.
- Trips are also copied into the browser. With no connection you can view and edit them, and changes upload later. Attachments need a connection, except those opened before on that device.
- If a trip was changed on another device in the meantime, the app asks which version to keep. The other one goes to `conflicts/`.
- Only one person is expected to use the app.

## Moving activities to another day

- One activity: open it and pick another day.
- Several: press "Select" on the day, tick them, then "Move to…" or "Copy to…". Copies do not get the attachments.
- A whole day: "Swap with…" exchanges the activities and notes of two days. Flights, stays and the files attached to the day itself stay.

"Undo" shows for 12 seconds after each of these.

## Flights

Add them with "Add flight" on the trip page or on a day, one for each leg. A flight shows on the day it leaves and the day it lands, in the calendar and in the exports. Times are local to each airport, so the app does not work out how long a flight takes.

## Code

| File | Purpose |
| --- | --- |
| `app/model.js` | Trip record, dates, edits. No page or storage code |
| `app/repo.js` | Trips in memory, offline copy, saving, conflicts |
| `app/store-folder.js`, `app/store-server.js`, `app/store-dropbox.js` | The three storage ways, with the same interface |
| `app/export.js`, `app/zip.js` | Markdown, print page, .zip |
| `app/app.js`, `app/dom.js`, `app/style.css` | Screens |
| `app/sw.js` | Opens the app with no signal. Add new files to its list |
| `app/icon*`, `odisea.ico` | The icon: browser and phone, and for a Windows shortcut |
| `serve.py`, `install_task.ps1` | The server, and the task that keeps it running |
| `app/tests.html` | Tests: open http://localhost:8440/tests.html |
| `test_serve.py` | Server tests: `python -m unittest test_serve.py` |
