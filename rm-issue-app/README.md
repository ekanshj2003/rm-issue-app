# RM Issue Slip app — MUMUKSH IMPEX LLP

Admin keeps a **BOM master** for every product and size. Staff choose a product and planned quantity; the app
calculates the raw material required from the BOM and prints the **RM Issue Slip** (A4, one page) with the
"Qty required" column filled in.

## Who sees what

| | Staff | Admin |
| --- | --- | --- |
| Make, fill and print slips | Yes | Yes |
| See Qty required on a slip | Yes | Yes |
| BOM master (qty per 1,000 pcs, wastage %) | **No** | Yes |
| Materials list, users, settings, backup | No | Yes |
| Delete a slip | No | Yes |

The BOM is checked on the server, so a staff login can't open it even by typing the address.

## How the calculation works

```
Qty required = Planned pcs ÷ 1,000 × Qty per 1,000 pcs × (1 + Wastage % ÷ 100)
```

- **kg items:** enter kg per 1,000 pcs. This equals grams per piece (7.8 kg per 1,000 pcs = 7.8 g per pc).
- **pcs items** (poly bags, cartons): enter pieces per 1,000 pcs. For a 42-pc pack that is 1,000 ÷ 42 = 23.81. These are rounded up to whole numbers on the slip.

The BOM screen shows the BOM weight per piece next to your standard weight, so you can spot a typing mistake.

## Install as an app on phone, PC and Mac

The app installs from the browser — no app store needed. Each device gets an **RM Issue** icon and the app opens
in its own window, like any installed app. Everyone sees the same live slips and BOMs from the server.

| Device | How to install |
| --- | --- |
| Android | Chrome → ⋮ menu → **Install app** |
| iPhone / iPad | Safari → Share → **Add to Home Screen** |
| Windows PC | Chrome or Edge → install icon (⊕) in the address bar → **Install** |
| Mac | Safari → File → **Add to Dock**, or Chrome → install icon (⊕) → **Install** |

The app also has an **Install app** page in its menu with these steps for the device you're on.

**Installing needs the app to be online at an `https://` address** (see "Run it online" below). Phones and other
computers can't install it from a plain `http://192.168…` office-network address — browsers only allow that for
`localhost` on the server computer itself.

## Run it on an office computer (simplest)

1. Install **Node.js 18 or newer** from https://nodejs.org.
2. Download this folder, open a terminal in it and run:
   ```
   npm install
   npm start
   ```
3. The first start prints the admin username and a random password in the terminal. Write them down.
4. Open http://localhost:3000 on that computer. Other PCs on the same network open `http://<that-computer's-IP>:3000`.
5. Log in as admin → **My password** to change it → **Users** to add staff logins → **BOM master** to enter your BOMs.

To set the first admin password yourself, start it with `ADMIN_PASSWORD=yourpassword npm start`
(on Windows PowerShell: `$env:ADMIN_PASSWORD="yourpassword"; npm start`).

## Run it online (access from anywhere)

Any Node.js host with a **persistent disk** works (Render with a disk, Railway with a volume, or a small VPS).

| Setting | Value |
| --- | --- |
| Build command | `npm install` |
| Start command | `npm start` |
| `DB_PATH` | a path on the persistent disk, e.g. `/data/app.db` |
| `ADMIN_PASSWORD` | your first admin password |

Without a persistent disk the host wipes the database on every restart — all BOMs and slips would be lost.

## Backups

Admin → **Settings** → **Download backup** saves the whole database (BOMs, slips, users) as one file. Do this every week.
To restore, stop the app, replace the database file (`data/app.db`, or your `DB_PATH`) with the backup, and start it again.

## Files

| File | What it is |
| --- | --- |
| `server.js` | Server, database, login and all calculations |
| `public/app.js` | The screens (slips, BOM master, users, settings) |
| `public/print.html` | The printable RM Issue Slip |
| `public/logo.png` | Company logo printed on the slip |
| `public/manifest.webmanifest`, `public/sw.js`, `public/icons/` | What makes it installable as an app |
| `data/app.db` | The database (created on first start, not in Git) |
