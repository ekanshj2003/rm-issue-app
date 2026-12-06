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

## Run it online for free (access from anywhere)

| Part | Service | Free plan |
| --- | --- | --- |
| Database (BOMs, slips, users) | [Neon](https://neon.com) Postgres | 1 GB storage, does not expire |
| App | [Render](https://render.com) web service | sleeps after 15 min idle; first open then takes about a minute |

1. Neon: create a project, copy its **connection string** (starts with `postgresql://`).
2. Render: **New → Web Service** → this repo → Build `npm install`, Start `npm start`, Instance **Free**.
3. Environment variables: `DATABASE_URL` = the Neon connection string, `ADMIN_PASSWORD` = your first admin password.

With `DATABASE_URL` set, the app stores everything in Neon, so nothing is lost when Render restarts or sleeps.
Without it, the app uses a local file (`data/app.db`) — fine on an office computer, but not on Render's free plan.

## Backups

Admin → **Settings** → **Download backup** saves the whole database (BOMs, slips, users) as one JSON file. Do this every week.

## Files

| File | What it is |
| --- | --- |
| `server.js` | Server, login and all calculations |
| `db.js` | Database: Neon/Postgres when `DATABASE_URL` is set, else a local file |
| `render.yaml` | Optional one-click Render setup (free plan) |
| `public/app.js` | The screens (slips, BOM master, users, settings) |
| `public/print.html` | The printable RM Issue Slip |
| `public/logo.png` | Company logo printed on the slip |
| `public/manifest.webmanifest`, `public/sw.js`, `public/icons/` | What makes it installable as an app |
| `data/app.db` | Local database file when running without `DATABASE_URL` (not in Git) |
