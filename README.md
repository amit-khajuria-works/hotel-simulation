# Hotel automation

A Node.js and Express bot for the hotel assessment. It assigns rooms, schedules cleaning and repairs, replies to guest messages, and handles inspection notices.

## Setup

Use Node.js 22 or later. Open the project folder in VS Code and run:

```bash
npm install
```

For the first setup, copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Add your hotel API key to `HOTEL_API_KEY` in `.env`. If you already have a working `.env`, keep it. Keep this file out of GitHub.

Run the local tests:

```bash
npm test
```

## Start a practice day

Click **Start a practice day** on the assessment website, then run:

```bash
npm start 2>&1 | tee practice.log
```

This starts the bot and saves the terminal output to `practice.log`. Open `http://127.0.0.1:5050/` to see the rooms, waiting guests, and notices. Keep the bot running until the day ends, then press `Ctrl+C`.

## Room assignments

The booking report updates once per hotel hour. Between reports, the bot reads events to catch arrivals, cancellations, and booking changes. Before assigning a guest, it checks for a clean, vacant room of the right size. Guests who need step-free access get a room on floor 1. A request for a bigger bed raises the minimum room category by one, up to a family room.

If a guest leaves after 30 hotel minutes, search `practice.log` for their booking ID. Look for the arrival time, the reason they were waiting, and any failed assignment. The bot measures the wait from the arrival event when available. If it first learns about the guest from a booking report, it uses the time it first saw them waiting. The hotel may have started counting earlier.

## Hotel notices

For an inspection that names rooms to keep empty and clean, the bot blocks new assignments to those rooms, looks for suitable rooms for their occupants, and schedules cleaning. Check the room status before the deadline.

For other notices, read the instructions in the terminal. You can send manual actions to `http://127.0.0.1:5050/command`. For example, if a notice asks you to stop assigning room 305, run this in a second terminal:

```bash
curl http://127.0.0.1:5050/command \
  -H 'Content-Type: application/json' \
  -d '{"action":"block","room":305}'
```

Blocking a room leaves its current guest in place. Use `evacuate` when the notice also requires moving the occupant.