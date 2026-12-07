# RM Issue Slip app — MUMUKSH IMPEX LLP

Admin keeps a **BOM master** for every product and size. Staff choose a product and planned quantity; the app
calculates the raw material required from the BOM and prints the **RM Issue Slip** (A4, one page) with the
"Qty required" column filled in.

## How the work flows

1. **Plant Manager** makes a **production order** for one machine and one shift: type the Brand / SKU (this picks
   the product and its BOM), planned qty, machine (dropdown), operator. The order number (e.g. PO-0001) is automatic and the
   location is always **RM Store**.
2. **Store Manager** issues material against the order on **issue slips** (ISS-0001, ISS-0002 …) as many times as
   needed. Each slip records who it was **issued to**, and the date and time are set automatically (24-hour).
   Each issue slip prints on its own.
3. Leftover material comes back on **return slips** (RET-0001 …), also as many as needed, with **returned by**.
4. At the end the Store Manager enters waste per material and the production report (good / rejected pcs).
   The order then shows **Completed**.

The order page adds up all issue and return slips: issued, returned, balance to issue and net consumed.

## Who can do what

| | Admin | Plant Manager | Store Manager |
| --- | --- | --- | --- |
| BOM master (incl. Brand / SKU names), materials, machines, settings, activity log | Yes | No | No |
| Users: add, edit, change role, disable, set passwords | Yes | No | No |
| Create a production order; change plan and planned qty | Yes | Until Completed | No |
| Make issue slips | Yes | No | Until the order is Completed |
| Make return slips | Yes | No | Yes |
| Edit an issue / return slip (reason required; old → new is shown on the slip and printout) | Any time | No | Same day, before Completed |
| Cancel an issue / return slip (reason required) | Any time | No | Same day, before Completed |
| Enter waste and the production report | Yes | No | Yes |
| Cancel an order (reason required) | Any time | Only before any issue slip | No |
| Restore a cancelled order, delete an order | Yes | No | No |
| See and print orders and slips | Yes | Yes | Yes |
| Consumption tab | Yes | Yes | No |
| See Qty required (BOM) and the extra % | Yes | Yes | No |
| BOM-vs-actual reconciliation | Yes | No | No |

Permissions are checked on the server, so nobody can get around them from the browser.

Safeguards:
- Every change is recorded (who, when, what). Each order has a History panel; Admin sees everything under **Activity**.
- Issue: more than the balance to issue needs a reason in Remarks. Return: never more than issued and not yet returned.
- Waste can't be more than net consumed; the production report needs at least one issue slip.
- An edited slip keeps its number and time. It shows **Edited** with a list of every change: who, when, the reason and old → new values. An issue slip can't be edited below what was already returned.
- Print buttons print straight from the same window; no new window opens.
- An issue slip whose material was already returned can't be cancelled until the return slip is cancelled.
- Numbers: a deleted order's number goes to the next new order. Cancelled orders and cancelled slips keep their numbers.
- If two people save the same order at once, the second is stopped with "Reload".
- There is always at least one active Admin. Login locks a username for 15 minutes after 10 wrong passwords.

## Brand / SKU names

Brand / SKU names are added in the **BOM master**, on each product's page ("Brand / SKU made with this BOM").
A product can have many SKUs; each SKU code belongs to one product only. On a new production order, typing the
SKU chooses its product and BOM. Removing an SKU that old orders used only hides it; those orders keep the name.

## Upgrading from the earlier version

On first start, the new version moves issued / returned quantities typed straight onto older orders into one issue
slip and one return slip per order (marked "entered before issue slips"), and turns typed machine names into
entries in the machine list. SKUs made earlier on the separate SKU list stay linked to their product; one that
was not linked to a product comes back when you type the same code on a product's BOM page. Existing order numbers (e.g. RMI-0001) stay; change the prefix for new orders under
Settings (new installs use PO-).

## Qty required and Qty to issue

```
Qty required = Planned pcs ÷ 1,000 × Qty per 1,000 pcs × (1 + BOM wastage %)
Qty to issue = Qty required × (1 + Extra to issue %)      (Settings, default 10 %)
```

- **Store Manager** sees only *Qty to issue* — on the order, the issue form, the printouts and the Consumption tab — and never the extra %.
- **Admin and Plant Manager** see both *Qty required (BOM)* and *Qty to issue*.
- Each slip keeps the extra % in force when it was made; changing the setting affects new slips only.
- Pieces (poly bags, cartons) are rounded up to whole numbers.
- The printed order shows only *Qty to issue*, because it goes to the store.

## Consumption and reconciliation

The **Consumption** tab totals, for any date range, product, shift or machine: qty required, issued, returned,
waste and net consumed per material, plus slip-wise figures. Download as CSV (opens in Excel) or print.

Admins also see the **reconciliation** for Completed slips:

```
Standard  = good pcs × BOM per pc
Allowed   = standard × (1 + BOM wastage %)
Variance  = actual net consumed (issued − returned) − standard
```

Red = used more than allowed, amber = above standard but within wastage, green = at or below standard.
Each slip keeps the BOM rate it was made with, so changing a BOM later doesn't change old reconciliations.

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
| `public/print.html` | Printable production order |
| `public/print-move.html` | Printable issue slip / return slip |
| `public/logo.png` | Company logo printed on the slip |
| `public/manifest.webmanifest`, `public/sw.js`, `public/icons/` | What makes it installable as an app |
| `data/app.db` | Local database file when running without `DATABASE_URL` (not in Git) |
