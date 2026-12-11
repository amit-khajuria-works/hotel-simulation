const test = require('node:test');
const assert = require('node:assert/strict');
const { HotelBot } = require('../src/bot');
const { suitable, chooseRoom } = require('../src/rooms');
const { classify } = require('../src/messages');
const { createApi } = require('../src/api');

function room(number, type, extra = {}) {
    return { room: number, floor: Math.floor(number / 100), type, clean: true, occupied_by: null, cleaner_inside: false, ...extra };
}

test('room size, cleanliness, vacancy, accessibility and preferences', () => {
    const booking = { booking_id: 'a', room_type: 'double', step_free: true };
    assert.equal(suitable(booking, room(101, 'single')), false);
    assert.equal(suitable(booking, room(203, 'double')), false);
    assert.equal(suitable(booking, room(103, 'double', { clean: false })), false);
    assert.equal(suitable(booking, room(103, 'double', { occupied_by: 'b' })), false);
    assert.equal(suitable(booking, room(105, 'family')), true);
    const guest = { booking_id: 'b', room_type: 'single', comment: 'Please give me a third floor room' };
    const rooms = [room(201, 'single'), room(301, 'single')];
    assert.equal(chooseRoom(guest, rooms, [], new Set(), new Set()).room, 301);
});

test('classify all matching topics, repairs, safety and refunds', () => {
    const result = classify('The shower is leaking, the floor is slippery and I want a refund.');
    assert.deepEqual(result.topics, ['room_problem', 'refund', 'safety']);
    assert.equal(result.repair, true);
    assert.equal(result.escalate, true);
    assert.equal(classify('Can I check in early?').escalate, false);
    assert.ok(classify('Can I check in early?').topics.includes('early_checkin'));
    assert.ok(classify('My flight is delayed').topics.includes('late_arrival'));
    assert.ok(classify('I left my passport behind').topics.includes('lost_property'));
    assert.ok(classify('The music is too loud').topics.includes('noise'));
});

class MockHotel {
    constructor() {
        this.time = '06:00';
        this.rooms = [room(101, 'single'), room(102, 'single', { clean: false }), room(103, 'double'), room(201, 'single'), room(202, 'single', { clean: false }), room(203, 'double'), room(204, 'double', { occupied_by: 'old' }), room(301, 'single', { clean: false })];
        this.bookings = [{ booking_id: 'a', room_type: 'single', status: 'booked', step_free: true }, { booking_id: 'b', room_type: 'double', comment: 'floor 2', status: 'booked' }, { booking_id: 'old', room_type: 'double', status: 'staying', room: 204 }];
        this.events = [];
        this.posts = [];
        this.finished = false;
    }
    event(type, data) {
        this.events.push({ event_id: this.events.length + 1, type, data, occurred_at: this.time });
    }
    async get(path) {
        if (path === '/status') return { finished: this.finished };
        if (path === '/rooms') return { rooms: structuredClone(this.rooms) };
        if (path === '/bookings') return { bookings: structuredClone(this.bookings) };
        if (path.startsWith('/events')) {
            const after = Number(path.split('=')[1]);
            const events = this.events.filter(e => e.event_id > after).slice(0, 50);
            return { events, next: events.at(-1)?.event_id ?? after };
        }
        throw new Error(path);
    }
    async post(path, body) {
        this.posts.push({ path, body });
        const r = this.rooms.find(x => x.room === body.room);
        if (path === '/assign') {
            assert.ok(r.clean && !r.occupied_by && !r.cleaner_inside);
            const old = this.rooms.find(x => x.occupied_by === body.booking_id);
            if (old) { old.occupied_by = null; old.clean = false; }
            r.occupied_by = body.booking_id;
        } else if (path === '/clean') {
            assert.ok(!r.clean && !r.occupied_by && !r.cleaner_inside);
            assert.ok(this.rooms.filter(x => x.cleaner_inside).length < 2);
            r.cleaner_inside = true;
        }
        return { ok: true };
    }
}

test('simulated day: arrivals, cleaning, messages, repair, stale report, notice and finish', async () => {
    const api = new MockHotel();
    const bot = new HotelBot(api);
    api.event('guest.arrived', { booking_id: 'a' });
    api.event('guest.arrived', { booking_id: 'b' });
    api.event('message.received', { message_id: 'm1', booking_id: 'old', text: 'The shower is leaking and the floor is slippery. I want a refund.' });
    await bot.tick();
    assert.equal(api.rooms.find(r => r.occupied_by === 'a').floor, 1);
    assert.equal(api.rooms.find(r => r.occupied_by === 'b').floor, 2);
    assert.equal(api.posts.filter(p => p.path === '/clean').length, 2);
    assert.equal(api.posts.filter(p => p.path === '/repair').length, 1);
    assert.equal(api.posts.find(p => p.path === '/reply').body.escalate, true);
    await bot.tick();
    assert.equal(api.posts.filter(p => p.path === '/reply').length, 1);
    assert.equal(api.posts.filter(p => p.path === '/repair').length, 1);
    api.time = '06:45';
    for (const r of api.rooms.filter(r => r.cleaner_inside)) {
        r.cleaner_inside = false; r.clean = true;
        api.event('cleaning.finished', { room: r.room });
    }
    api.event('repair.finished', { room: 204 });
    api.event('booking.created', { booking_id: 'c', room_type: 'single', status: 'booked' });
    api.event('booking.changed', { booking_id: 'c', changes: { comment: 'floor 3', room_type: { new: 'double' } } });
    api.event('booking.cancelled', { booking_id: 'c' });
    api.event('notice', { text: 'Close floor 2 and move all guests by 08:00.' });
    await bot.tick();
    assert.equal(bot.notices.length, 1);
    assert.equal(bot.getBooking('c').room_type, 'double');
    assert.equal(bot.getBooking('c').status, 'cancelled');
    await bot.command({ action: 'evacuate', room: 203 });
    assert.equal(api.rooms.find(r => r.room === 203).occupied_by, null);
    assert.ok(bot.blocked.has(203));
    api.time = '07:00';
    const checkedOut = api.rooms.find(r => r.occupied_by === 'a');
    checkedOut.occupied_by = null; checkedOut.clean = false;
    api.event('guest.checked_out', { booking_id: 'a', room: checkedOut.room });
    await bot.tick();
    assert.equal(bot.getBooking('a').status, 'checked_out');
    api.finished = true;
    await bot.tick();
    assert.equal(bot.finished, true);
});

test('booking report cannot undo live booking changes; event pagination', async () => {
    const api = new MockHotel();
    const bot = new HotelBot(api);
    await bot.refreshBookings();
    for (let i = 0; i < 50; i++) api.event('booking.created', { booking_id: 'x' + i, room_type: 'single' });
    api.event('booking.changed', { booking_id: 'a', changes: { room_type: 'double' } });
    await bot.readEvents();
    assert.equal(bot.cursor, 51);
    api.time = '07:00';
    await bot.refreshBookings();
    assert.equal(bot.getBooking('a').room_type, 'double');
});

test('one API queue spaces requests and uses bearer authentication', async () => {
    const calls = [];
    const api = createApi('https://mock.test', 'test-key', async (url, options) => {
        calls.push({ url, options, at: Date.now() });
        return new Response(JSON.stringify({ hotel_time: '06:00' }));
    });
    await Promise.all([api.get('/status'), api.post('/clean', { room: 101 }), api.get('/rooms')]);
    assert.equal(calls[0].options.headers.Authorization, 'Bearer test-key');
    assert.equal(JSON.parse(calls[1].options.body).room, 101);
    assert.ok(calls[1].at - calls[0].at >= 245);
    assert.ok(calls[2].at - calls[1].at >= 245);
});

test('an unavailable status endpoint or one rejected assignment does not prevent another arrival', async () => {
    const api = new MockHotel();
    const bot = new HotelBot(api);
    api.event('guest.arrived', { booking_id: 'a' });
    api.event('guest.arrived', { booking_id: 'b' });
    const get = api.get.bind(api);
    api.get = async path => {
        if (path === '/status') throw new Error('GET /status (HTTP 503): The hotel system is not responding.');
        return get(path);
    };
    const post = api.post.bind(api);
    let rejected = false;
    api.post = async (path, body) => {
        if (path === '/assign' && !rejected) {
            rejected = true;
            throw new Error('POST /assign (HTTP 503): The hotel system is not responding.');
        }
        return post(path, body);
    };
    await bot.tick();
    assert.equal(api.posts.filter(p => p.path === '/assign').length, 1);
    await bot.tick();
    assert.equal(api.posts.filter(p => p.path === '/assign').length, 2);
    assert.equal(bot.waitingGuests().length, 0);
});

test('practice inspection: move both guests, prioritize cleaners, hold rooms until 18:15', async () => {
    const api = new MockHotel();
    api.time = '14:00';
    api.rooms = [
        room(105, 'family'), room(205, 'family'),
        room(305, 'family', { occupied_by: 'a' }),
        room(405, 'family', { occupied_by: 'b' }),
        room(102, 'single', { clean: false }), room(202, 'single', { clean: false })
    ];
    api.bookings = [
        { booking_id: 'a', room_type: 'family', room: 305, status: 'staying' },
        { booking_id: 'b', room_type: 'family', room: 405, status: 'staying' }
    ];
    api.event('notice', { text: 'A safety inspector is coming. Rooms 305 and 405 must be empty and clean at 17:15 and stay that way for one hour. Guests in those rooms need to be moved.' });
    const bot = new HotelBot(api);
    await bot.tick();
    assert.deepEqual([...bot.blocked], [305, 405]);
    assert.deepEqual(api.posts.filter(p => p.path === '/clean').map(p => p.body.room).sort(), [305, 405]);
    assert.equal(api.rooms.find(r => r.room === 305).occupied_by, null);
    assert.equal(api.rooms.find(r => r.room === 405).occupied_by, null);
    api.time = '14:30';
    for (const r of api.rooms.filter(r => r.cleaner_inside)) {
        r.clean = true;
        r.cleaner_inside = false;
        api.event('cleaning.finished', { room: r.room });
    }
    await bot.tick();
    assert.equal(bot.inspections[0].ready, true);
    api.time = '17:15';
    await bot.tick();
    assert.equal(bot.blocked.has(305), true);
    assert.equal(bot.blocked.has(405), true);
    api.time = '18:14';
    await bot.tick();
    assert.equal(bot.blocked.has(305), true);
    api.time = '18:15';
    await bot.tick();
    assert.equal(bot.blocked.has(305), false);
    assert.equal(bot.blocked.has(405), false);
});

test('inspection retries when no suitable relocation room is available yet', async () => {
    const api = new MockHotel();
    api.time = '14:00';
    api.rooms = [room(305, 'family', { occupied_by: 'a' }), room(205, 'family', { clean: false })];
    api.bookings = [{ booking_id: 'a', room_type: 'family', room: 305, status: 'staying' }];
    api.event('notice', { text: 'Room 305 must be empty and clean by 17:15 and stay that way for one hour.' });
    const bot = new HotelBot(api);
    await bot.tick();
    assert.equal(bot.blocked.has(305), true);
    assert.equal(api.rooms.find(r => r.room === 205).cleaner_inside, true);
    api.time = '14:30';
    const replacement = api.rooms.find(r => r.room === 205);
    replacement.cleaner_inside = false;
    replacement.clean = true;
    api.event('cleaning.finished', { room: 205 });
    await bot.tick();
    assert.equal(replacement.occupied_by, 'a');
    assert.equal(api.rooms.find(r => r.room === 305).cleaner_inside, true);
});

test('API errors include HTTP status and endpoint without leaking the key', async () => {
    const api = createApi('https://mock.test', 'private-test-key', async () => new Response(JSON.stringify({ error: 'The hotel system is not responding.' }), { status: 503 }));
    await assert.rejects(api.get('/rooms'), error => error.message.includes('GET /rooms (HTTP 503)') && !error.message.includes('private-test-key'));
});

test('critical GET requests retry once on 503 but POST requests do not', async () => {
    const calls = [];
    const api = createApi('https://mock.test', 'test-key', async (url, options) => {
        calls.push({ url, method: options.method, at: Date.now() });
        if (calls.length === 2) return new Response(JSON.stringify({ rooms: [], hotel_time: '06:00' }));
        return new Response(JSON.stringify({ error: 'Unavailable' }), { status: 503 });
    });
    assert.deepEqual((await api.get('/rooms')).rooms, []);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].at - calls[0].at >= 245);
    await assert.rejects(api.post('/assign', { booking_id: 'a', room: 101 }));
    assert.equal(calls.length, 3);
});

test('keep the only clean family room for a known upcoming family when an alternative exists', () => {
    const guest = { booking_id: 'single', room_type: 'single', comment: 'room 405' };
    const family = { booking_id: 'family', room_type: 'family', status: 'booked', arrival_time: '07:00' };
    const rooms = [room(201, 'single'), room(405, 'family')];
    assert.equal(chooseRoom(guest, rooms, [guest, family], new Set(), new Set(), 360).room, 201);
    assert.equal(chooseRoom(guest, [rooms[1]], [guest, family], new Set(), new Set(), 360).room, 405);
});

test('prepare scarce rooms for multiple upcoming bookings before they arrive', async () => {
    const api = new MockHotel();
    api.rooms = [room(101, 'single', { clean: false }), room(102, 'single', { clean: false }), room(203, 'double', { clean: false }), room(303, 'double', { clean: false })];
    api.bookings = [
        { booking_id: 'a', room_type: 'double', status: 'booked', arrival_time: '07:15' },
        { booking_id: 'b', room_type: 'double', status: 'booked', arrival_time: '07:20' }
    ];
    const bot = new HotelBot(api);
    await bot.tick();
    assert.deepEqual(api.posts.filter(p => p.path === '/clean').map(p => p.body.room).sort(), [203, 303]);
});

test('known arrivals can be assigned when event feed fails', async () => {
    const api = new MockHotel();
    const bot = new HotelBot(api);
    await bot.refreshBookings();
    api.event('guest.arrived', { booking_id: 'a' });
    await bot.readEvents();
    const get = api.get.bind(api);
    api.get = async path => {
        if (path.startsWith('/events')) throw new Error('HTTP 503');
        return get(path);
    };
    await bot.tick();
    assert.ok(api.rooms.some(r => r.occupied_by === 'a'));
});

test('do not assign when live room refresh fails', async () => {
    const api = new MockHotel();
    const bot = new HotelBot(api);
    await bot.refreshBookings();
    await bot.refreshRooms();
    api.event('guest.arrived', { booking_id: 'a' });
    await bot.readEvents();
    const get = api.get.bind(api);
    api.get = async path => {
        if (path.startsWith('/events') || path === '/rooms') throw new Error('HTTP 503');
        return get(path);
    };
    await bot.tick();
    assert.equal(api.posts.filter(p => p.path === '/assign').length, 0);
});

test('guest requesting a bigger bed gets a larger room', () => {
    const booking = {
        booking_id: 'sam',
        room_type: 'single',
        comment: 'My sister is joining me now, so we need a bigger bed than I booked.'
    };
    const rooms = [room(201, 'single'), room(203, 'double')];
    assert.equal(suitable(booking, rooms[0]), false);
    assert.equal(chooseRoom(booking, rooms, []).room, 203);
});

test('a waiting report with an old planned arrival still gets an available room', async () => {
    const api = new MockHotel();
    api.time = '09:00';
    api.bookings = [{ booking_id: 'late', status: 'waiting', room_type: 'single', arrival_time: '08:00' }];
    const bot = new HotelBot(api);
    await bot.tick();
    assert.ok(api.rooms.some(r => r.occupied_by === 'late'));
});

test('an actual arrival timestamp still enforces the 30-minute limit', async () => {
    const api = new MockHotel();
    api.event('guest.arrived', { booking_id: 'a' });
    api.time = '06:30';
    const bot = new HotelBot(api);
    await bot.tick();
    assert.equal(bot.getBooking('a').status, 'left');
    assert.ok(!api.rooms.some(r => r.occupied_by === 'a'));
});

test('a booking read failure at the hour boundary is throttled on the next tick', async () => {
    const api = new MockHotel();
    const bot = new HotelBot(api);
    await bot.refreshBookings();
    api.time = '07:00';
    let attempts = 0;
    api.get = async () => { attempts++; throw new Error('HTTP 503'); };
    await assert.rejects(bot.refreshBookings());
    await bot.refreshBookings();
    assert.equal(attempts, 1);
});

test('repeated reports do not restart the clock for a report-only waiting guest', async () => {
    const api = new MockHotel();
    api.time = '06:50';
    api.rooms = [];
    api.bookings = [{ booking_id: 'late', status: 'waiting', room_type: 'single', arrival_time: '06:00' }];
    const bot = new HotelBot(api);
    await bot.tick();
    assert.equal(bot.getBooking('late').status, 'waiting');
    api.time = '07:20';
    api.rooms = [room(201, 'single')];
    await bot.tick();
    assert.equal(bot.getBooking('late').status, 'left');
    assert.equal(api.posts.length, 0);
});

test('waiting report advances a booked guest when the arrival event is unavailable', async () => {
    const api = new MockHotel();
    api.rooms = [room(101, 'single')];
    api.bookings = [{ booking_id: 'report', status: 'booked', room_type: 'single' }];
    api.event('booking.created', api.bookings[0]);
    const bot = new HotelBot(api);
    await bot.tick();
    assert.equal(api.posts.length, 0);

    api.time = '07:00';
    api.bookings = [{ ...api.bookings[0], status: 'waiting' }];
    const get = api.get.bind(api);
    api.get = path => {
        if (path.startsWith('/events')) throw new Error('HTTP 503');
        return get(path);
    };
    await bot.tick();
    assert.equal(api.rooms[0].occupied_by, 'report');
    assert.equal(bot.getBooking('report').firstSeenWaiting, 420);
});

test('last free cleaner prepares a needed family room before an unrelated old single', async () => {
    const api = new MockHotel();
    api.time = '10:00';
    api.rooms = [
        room(101, 'single', { clean: false, cleaner_inside: true }),
        room(201, 'single', { clean: false }),
        room(305, 'family', { clean: false })
    ];
    api.bookings = [{ booking_id: 'family', room_type: 'family', status: 'booked', arrival_time: '10:15' }];
    const bot = new HotelBot(api);
    bot.dirtySince.set(201, 360); // Vacant and dirty since 06:00.
    await bot.tick();
    assert.deepEqual(api.posts.filter(p => p.path === '/clean').map(p => p.body.room), [305]);
});

test('an assignment accepted before a timeout is reconciled while the next guest still gets a room', async () => {
    const api = new MockHotel();
    api.event('guest.arrived', { booking_id: 'a' });
    api.event('guest.arrived', { booking_id: 'b' });
    const post = api.post.bind(api);
    let timedOut = false;
    api.post = async (path, body) => {
        const result = await post(path, body);
        if (path === '/assign' && !timedOut) {
            timedOut = true;
            throw new Error('Response timed out');
        }
        return result;
    };
    const bot = new HotelBot(api);
    await bot.tick();
    await bot.tick();
    for (const id of ['a', 'b']) {
        assert.equal(bot.getBooking(id).status, 'staying');
        assert.ok(api.rooms.some(r => r.occupied_by === id));
        assert.equal(api.posts.filter(p => p.path === '/assign' && p.body.booking_id === id).length, 1);
    }
});

test('an empty category on an arrival lets the report supply the required family room', async () => {
    const api = new MockHotel();
    api.bookings = [{ booking_id: 'partial', room_type: 'family', status: 'waiting' }];
    api.rooms = [room(201, 'single'), room(305, 'family')];
    api.event('guest.arrived', { booking_id: 'partial', room_type: null });
    const bot = new HotelBot(api);
    await bot.tick();
    assert.equal(api.rooms[1].occupied_by, 'partial');
    assert.equal(api.rooms[0].occupied_by, null);
});

test('a replayed arrival cannot reopen a checked-out booking', async () => {
    const api = new MockHotel();
    const bot = new HotelBot(api);
    api.event('guest.arrived', { booking_id: 'a' });
    await bot.tick();
    api.event('guest.checked_out', { booking_id: 'a' });
    api.rooms.find(r => r.occupied_by === 'a').occupied_by = null;
    await bot.tick();
    const get = api.get.bind(api);
    api.get = path => path.startsWith('/events')
        ? { events: [api.events[0]], next: 3 } : get(path);
    await bot.tick();
    assert.equal(bot.getBooking('a').status, 'checked_out');
    assert.equal(api.posts.filter(p => p.path === '/assign').length, 1);
    assert.equal(bot.cursor, 3);
});

test('an ID-only arrival uses booking events and fetches the stale report only once per hour', async () => {
    const api = new MockHotel();
    api.time = '12:00';
    api.bookings = [];
    api.rooms = [room(201, 'single'), room(103, 'double'), room(305, 'family')];
    const get = api.get.bind(api);
    const reportReads = [];
    api.get = path => {
        if (path === '/bookings') reportReads.push(api.time);
        return get(path);
    };
    const bot = new HotelBot(api);
    api.event('booking.created', { booking_id: 'known', room_type: 'single' });
    api.event('booking.changed', { booking_id: 'known', changes: { room_type: 'double', step_free: true } });
    await bot.tick();

    api.time = '12:40';
    bot.lastReportAttempt = 0; // The real-time retry delay has elapsed.
    api.event('guest.arrived', { booking_id: 'known' });
    api.event('guest.arrived', { booking_id: 'unknown' });
    await bot.tick();
    assert.equal(api.rooms.find(r => r.occupied_by === 'known')?.room, 103);
    assert.ok(!api.rooms.some(r => r.occupied_by === 'unknown'));
    assert.deepEqual(reportReads, ['12:00']);

    api.time = '13:00';
    api.bookings = [{ booking_id: 'unknown', room_type: 'family', status: 'booked' }];
    await bot.tick();
    assert.equal(api.rooms.find(r => r.occupied_by === 'unknown')?.room, 305);
    assert.deepEqual(reportReads, ['12:00', '13:00']);
});
