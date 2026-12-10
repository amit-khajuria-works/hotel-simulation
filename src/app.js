const express = require('express');
const { createApi } = require('./api');
const { HotelBot } = require('./bot');

const port = Number(process.env.PORT) || 5050;
const api = createApi(process.env.HOTEL_API_URL, process.env.HOTEL_API_KEY);
const bot = new HotelBot(api);
const app = express();

app.use(express.json());
app.get('/', (req, res) => {
    res.json({ running: bot.running, finished: bot.finished, hotel_time: api.time, rooms: bot.rooms, notices: bot.notices, blocked: [...bot.blocked], waiting: bot.waitingGuests(), inspections: bot.inspections });
});

// Optional manual action for the unexpected notice, using curl or Postman.
app.post('/command', async (req, res) => {
    const origin = req.get('origin');
    if (origin && ![`http://localhost:${port}`, `http://127.0.0.1:${port}`].includes(origin)) {
        return res.status(403).json({ error: 'Use the desktop Postman app or curl without an Origin header' });
    }
    if (!req.is('application/json')) return res.status(415).json({ error: 'Select raw JSON in Postman' });
    try {
        res.json(await bot.enqueue(req.body));
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.listen(port, '127.0.0.1', () => {
    console.log(`Hotel bot running. Status: http://127.0.0.1:${port}`);
    bot.run().catch(error => console.error(error.message));
});
