# Trip planner

Plan a trip day by day: calendar, activities, stays, attachments, and export to Markdown and PDF.
Plain HTML and JavaScript, no build step and no packages to install.

## Start

Double-click `Trip_planner.bat`. It starts the app and opens it in your default browser; close its window to stop. Or start it by hand:

```powershell
python serve.py
```

Open http://localhost:8440 in Chrome or Edge and choose a folder, for example a new folder inside your Dropbox.
`http://localhost:8440/?demo` opens a sample trip that stays in the browser and touches no folder.

The server only delivers the app's files. The browser reads and writes the trips itself. After the first visit the page also opens when the server is not running.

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

Two ways to reach that folder, with the same files in both:

| | Local folder | Dropbox sign-in |
| --- | --- | --- |
| For | Chrome or Edge on a computer | Phone, or a computer without the Dropbox app |
| Needs | Nothing | A Dropbox app key (below); HTTPS hosting for the phone |
| Uploading | The Dropbox desktop app | The trip planner itself |

## Turn on Dropbox sign-in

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

## Code

| File | Purpose |
| --- | --- |
| `app/model.js` | Trip record, dates, edits. No page or storage code |
| `app/repo.js` | Trips in memory, offline copy, saving, conflicts |
| `app/store-folder.js`, `app/store-dropbox.js` | The two storage ways, with the same interface |
| `app/export.js`, `app/zip.js` | Markdown, print page, .zip |
| `app/app.js`, `app/dom.js`, `app/style.css` | Screens |
| `app/sw.js` | Opens the app with no signal. Add new files to its list |
| `app/tests.html` | Tests: open http://localhost:8440/tests.html |
