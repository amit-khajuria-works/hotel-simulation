const { sleep } = require('./api');
const { vacant, guestRoom, fitsGuest, stepFree, suitable, chooseRoom, isTrue } = require('./rooms');
const { classify } = require('./messages');

function minutes(time) {
    if (typeof time === 'number') return time;
    const match = String(time ?? '').match(/(\d{1,2}):(\d{2})/);
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function list(data, key) {
    const rows = Array.isArray(data) ? data : data[key] ?? data.data?.[key] ?? data.data;
    if (!Array.isArray(rows)) throw new Error(`Invalid ${key} response`);
    return rows;
}

function bookingFields(data) {
    const fields = { ...data, ...data.booking, ...data.booking_details };
    for (const changes of [data.changes, data.changed]) {
        if (Array.isArray(changes)) {
            for (const change of changes) if (change.field) fields[change.field] = change.new_value ?? change.new ?? change.to ?? change.value;
        } else if (changes && typeof changes === 'object') {
            Object.assign(fields, changes);
        }
    }
    if (data.field) fields[data.field] = data.new_value ?? data.new ?? data.to ?? data.value;
    const result = {};
    for (const key of ['booking_id', 'guest', 'room_type', 'children', 'step_free', 'nights', 'status', 'room', 'comment', 'arrival_time', 'checkout_due']) {
        if (!(key in fields)) continue;
        const value = fields[key];
        result[key] = value && typeof value === 'object' && ('new' in value || 'new_value' in value || 'to' in value)
            ? value.new_value ?? value.new ?? value.to : value;
    }
    if (!result.room_type && fields.type && ['single', 'double', 'family'].includes(String(fields.type).toLowerCase())) {
        result.room_type = fields.type;
    }
    return result;
}

function isWaiting(booking) {
    const status = String(booking.status ?? '').toLowerCase().replace(/\s+/g, '_');
    return /^(arrived|waiting|awaiting.?room|check.?in.?pending|waiting.?for.?room)$/.test(status);
}

// Only automate a clear instruction naming rooms to keep empty and clean.
// Other kinds of notices remain visible for manual handling.
function inspectionNotice(text, now) {
    text = String(text ?? '');
    const named = text.match(/\brooms?\s+((?:[1-4]0[1-5])(?:\s*(?:,|and|&)\s*(?:[1-4]0[1-5]))*)\s+must\s+be\s+(?:empty|vacant)\s+and\s+clean\s+(?:at|by)\s+(\d{1,2}:\d{2})\b/i);
    if (!named) return null;
    const rooms = [...new Set(named[1].match(/[1-4]0[1-5]/g).map(Number))];
    const deadline = minutes(named[2]);
    if (deadline == null || deadline < now) return null;
    let until = null;
    const hold = text.match(/(?:stay|remain|keep)[^.]*?\bfor\s+(one|two|\d+)\s+hours?\b/i);
    if (hold) until = deadline + (hold[1].toLowerCase() === 'one' ? 1 : hold[1].toLowerCase() === 'two' ? 2 : Number(hold[1])) * 60;
    const explicit = text.match(/\buntil\s+(\d{1,2}:\d{2})\b/i);
    if (explicit && minutes(explicit[1]) >= deadline) until = minutes(explicit[1]);
    return { rooms, deadline, until, released: false };
}

class HotelBot {
    constructor(api) {
        this.api = api;
        this.cursor = 0;
        this.seenEvents = new Set();
        this.bookings = new Map();
        this.eventFields = new Map();
        this.rooms = [];
        this.messages = new Map();
        this.dirtySince = new Map();
        this.repairs = new Map();
        this.activeRepair = null;
        this.blocked = new Set();
        this.notices = [];
        this.inspections = [];
        this.waitingLogs = new Map();
        this.assignmentChecks = new Map();
        this.lastReportAttempt = 0;
        this.lastAttemptHour = null;
        this.manualBlocks = new Set();
        this.commands = [];
        this.reportHour = null;
        this.reportBookingIds = null;
        this.finished = false;
        this.running = false;
    }

    now() { return minutes(this.api.time) ?? 360; }
    log(text) { console.log(`[${this.api.time ?? '--:--'}] ${text}`); }
    getBooking(id) { return this.bookings.get(String(id)); }

    // The live events take priority over the hourly booking report.
    updateBooking(data, event = false) {
        const fields = bookingFields(data);
        if (fields.booking_id == null) return;
        const key = String(fields.booking_id);
        const booking = this.bookings.get(key) || { booking_id: fields.booking_id };
        const changed = this.eventFields.get(key) || new Set();
        for (const [field, value] of Object.entries(fields)) {
            // A partial event cannot establish a room category or veto one from the report.
            if (field === 'room_type' && (value == null || String(value).trim() === '')) continue;
            // A report can reveal an arrival missed by the event feed.
            const reportedArrival = field === 'status' && String(booking.status).toLowerCase() === 'booked' && isWaiting(fields);
            if (event || !changed.has(field) || reportedArrival) booking[field] = value;
            if (event) changed.add(field);
        }
        this.bookings.set(key, booking);
        this.eventFields.set(key, changed);
        return booking;
    }

    async refreshBookings() {
        const hour = Math.floor(this.now() / 60);
        if (hour === this.reportHour) return;
        if (this.lastAttemptHour === hour && Date.now() - this.lastReportAttempt < 2000) return;
        this.lastAttemptHour = hour;
        this.lastReportAttempt = Date.now();
        const report = await this.api.get('/bookings');
        const reportBookingIds = new Set();
        const rows = list(report, 'bookings');
        for (const row of rows) {
            const booking = this.updateBooking(row);
            if (booking) reportBookingIds.add(String(booking.booking_id));
            if (booking && isWaiting(booking) && booking.firstSeenWaiting == null) {
                booking.firstSeenWaiting = this.now();
                if (booking.arrivedAt == null) this.log(`Booking report shows ${booking.booking_id} waiting; planned arrival=${booking.arrival_time ?? "unknown"}`);
            }
        }
        this.reportBookingIds = reportBookingIds;
        this.reportHour = hour;
        this.log(`Booking report: ${rows.length} rows, ${reportBookingIds.size} distinct booking IDs`);
    }

    async readEvents() {
        while (true) {
            const data = await this.api.get(`/events?after=${encodeURIComponent(this.cursor)}`);
            const events = list(data, 'events');
            for (const event of events) {
                const id = event.event_id;
                if (id != null && this.seenEvents.has(String(id))) continue;
                this.handleEvent(event);
                if (id != null) this.seenEvents.add(String(id));
            }
            const next = data.next ?? data.data?.next ?? events.at(-1)?.event_id ?? this.cursor;
            if (String(next) === String(this.cursor)) break;
            this.cursor = next;
            if (events.length < 50) break;
        }
    }

    handleEvent(event) {
        const data = event.data || {};
        const id = data.booking_id ?? data.booking?.booking_id ?? data.message?.booking_id ?? data.id;
        const at = minutes(event.occurred_at) ?? this.now();
        switch (event.type) {
            case 'booking.created':
            case 'booking.changed': {
                const booking = this.updateBooking({ ...data, booking_id: id }, true);
                this.log(`${event.type} event=${event.event_id} occurred=${event.occurred_at} booking=${booking?.booking_id ?? 'unknown'} cached room_type=${booking?.room_type ?? 'unknown'}`);
                break;
            }
            case 'booking.cancelled':
                this.updateBooking({ booking_id: id, status: 'cancelled' }, true);
                break;
            case 'guest.arrived': {
                const booking = this.updateBooking({ ...bookingFields(data), booking_id: id, status: 'arrived' }, true);
                if (booking) {
                    booking.arrivedAt = at;
                    this.log(`Arrival: ${booking.guest?.name ?? booking.guest ?? id} (${id}) event=${event.event_id} after=${this.cursor} arrived=${event.occurred_at}`);
                }
                break;
            }
            case 'guest.checked_out': {
                const room = Number(data.room ?? this.getBooking(id)?.room);
                if (room) this.dirtySince.set(room, at);
                this.updateBooking({ booking_id: id, status: 'checked_out', room: null }, true);
                break;
            }
            case 'message.received': {
                const message = data.message ?? data;
                const messageId = message.message_id ?? message.id;
                if (messageId != null && !this.messages.has(String(messageId))) {
                    const booking = this.getBooking(id);
                    this.messages.set(String(messageId), {
                        ...message, message_id: messageId, booking_id: id, at,
                        room: Number(message.room ?? booking?.room) || null,
                        intent: classify(message.text), replied: false, repairQueued: false
                    });
                }
                break;
            }
            case 'cleaning.finished':
                this.log(`Cleaner finished room ${data.room} at ${event.occurred_at ?? this.api.time}`);
                this.dirtySince.delete(Number(data.room));
                break;
            case 'repair.finished': {
                const room = Number(data.room);
                this.repairs.delete(room);
                if (this.activeRepair?.room === room) this.activeRepair = null;
                break;
            }
            case 'notice': {
                const text = typeof data === 'string' ? data : data.text ?? event.text;
                this.notices.push({ text, at: event.occurred_at, deadline: data.deadline ?? data.deadline_at });
                this.log(`NOTICE: ${text}${data.deadline ? ` Deadline: ${data.deadline}` : ''}`);
                const inspection = inspectionNotice(text, this.now());
                if (inspection) {
                    this.inspections.push(inspection);
                    for (const room of inspection.rooms) this.blocked.add(room);
                    this.log(`Inspection rooms blocked: ${inspection.rooms.join(', ')}. Moving guests and cleaning automatically.`);
                } else {
                    this.log('Review the notice now. Use the local /command endpoint if action is needed.');
                }
                break;
            }
        }
    }

    async refreshRooms() {
        const data = await this.api.get('/rooms');
        this.rooms = list(data, 'rooms').map(room => ({
            ...room, room: Number(room.room), floor: Number(room.floor),
            type: String(room.type).toLowerCase()
        }));
        for (const room of this.rooms) {
            if (vacant(room) && !isTrue(room.clean) && !this.dirtySince.has(room.room)) this.dirtySince.set(room.room, this.now());
            if (isTrue(room.clean)) this.dirtySince.delete(room.room);
        }
        for (const [id, target] of this.assignmentChecks) {
            const actual = guestRoom(this.getBooking(id), this.rooms);
            const room = this.rooms.find(r => r.room === target);
            const state = !room ? 'missing' : vacant(room) ? 'vacant' : 'occupied';
            this.log(`Assignment check (${id}): target=${target} ${state}, guest room=${actual?.room ?? 'unconfirmed'}`);
        }
        this.assignmentChecks.clear();
        for (const booking of this.bookings.values()) {
            if (/cancel|checked.?out|left|depart|no.?show/.test(String(booking.status))) continue;
            const room = guestRoom(booking, this.rooms);
            if (room) this.updateBooking({ booking_id: booking.booking_id, room: room.room, status: 'staying' }, true);
        }
    }

    repairRooms() { return new Set(this.repairs.keys()); }

    async assign(booking, room) {
        if (!booking || !room || !suitable(booking, room, this.blocked, this.repairRooms())) throw new Error('Room is not suitable or available');
        const oldRoom = guestRoom(booking, this.rooms);
        this.assignmentChecks.set(booking.booking_id, room.room);
        this.log(`POST /assign (${booking.booking_id}) room=${room.room} booked=${booking.room_type} step_free=${stepFree(booking)} comment=${JSON.stringify(booking.comment ?? '')}`);
        await this.api.post('/assign', { booking_id: booking.booking_id, room: room.room });
        if (oldRoom) {
            oldRoom.occupied_by = null;
            oldRoom.clean = false;
            this.dirtySince.set(oldRoom.room, this.now());
        }
        room.occupied_by = booking.booking_id;
        this.updateBooking({ booking_id: booking.booking_id, room: room.room, status: 'staying' }, true);
        this.log(`${oldRoom ? 'Moved' : 'Assigned'} ${booking.guest?.name ?? booking.guest ?? booking.booking_id} (${booking.booking_id}) to room ${room.room}`);
    }

    waitingGuests() {
        return [...this.bookings.values()].filter(booking =>
            isWaiting(booking) && !guestRoom(booking, this.rooms));
    }

    logWaiting(booking, reason) {
        const key = String(booking.booking_id);
        if (this.waitingLogs.get(key) === reason) return;
        this.waitingLogs.set(key, reason);
        this.log(`Waiting: ${booking.guest?.name ?? booking.guest ?? key} (${key}) - ${reason}`);
    }

    async assignArrivals() {
        const guests = this.waitingGuests();
        const availableCount = booking => this.rooms.filter(room => suitable(booking, room, this.blocked, this.repairRooms())).length;
        // Guests with limited choices first; break ties by arrival time.
        guests.sort((a, b) => availableCount(a) - availableCount(b) || (a.arrivedAt ?? 0) - (b.arrivedAt ?? 0));
        for (const booking of guests) {
            if (!isWaiting(booking) || guestRoom(booking, this.rooms)) continue;
            // A scheduled arrival can be hours earlier than the actual check-in.
            const arrived = booking.arrivedAt ?? booking.firstSeenWaiting ?? this.now();
            if (this.now() - arrived >= 30) {
                this.updateBooking({ booking_id: booking.booking_id, status: 'left' }, true);
                this.log(`Guest ${booking.guest?.name ?? booking.guest ?? booking.booking_id} (${booking.booking_id}) exceeded the waiting limit: ${this.waitingLogs.get(String(booking.booking_id)) || 'arrival or assignment delayed'}`);
                continue;
            }
            if (!booking.room_type) {
                let detail = 'no successful booking report yet';
                if (this.reportBookingIds) {
                    detail = this.reportBookingIds.has(String(booking.booking_id))
                        ? 'latest report matched this ID without a room category'
                        : `no matching ID among ${this.reportBookingIds.size} parsed bookings in latest report`;
                }
                this.logWaiting(booking, `booking room type missing; ${detail}`);
                continue;
            }
            const room = chooseRoom(booking, this.rooms, [...this.bookings.values()], this.blocked, this.repairRooms(), this.now());
            if (!room) {
                const candidates = this.rooms.filter(r => fitsGuest(booking, r)).map(r => {
                    const reasons = [];
                    if (!vacant(r)) reasons.push('occupied');
                    if (!isTrue(r.clean)) reasons.push('dirty');
                    if (isTrue(r.cleaner_inside)) reasons.push('cleaning');
                    if (this.blocked.has(r.room)) reasons.push('blocked');
                    if (this.repairs.has(r.room)) reasons.push('repair');
                    return `${r.room}=${reasons.join('+')}`;
                });
                this.logWaiting(booking, `booked=${booking.room_type} step_free=${stepFree(booking)} comment=${JSON.stringify(booking.comment ?? '')}; matching rooms: ${candidates.join(', ') || 'none'}`);
                continue;
            }
            try {
                await this.assign(booking, room);
                this.waitingLogs.delete(String(booking.booking_id));
            } catch (error) {
                this.log(`Assignment failed for ${booking.booking_id}: ${error.message}`);
                // A timeout might mean the move succeeded; re-read rooms before using them again.
                if (!await this.attempt(() => this.refreshRooms())) return false;
            }
        }
        return true;
    }

    inspectionRoom(room) {
        return this.inspections.some(plan => !plan.released && plan.rooms.includes(room));
    }

    async prepareInspections() {
        for (const plan of this.inspections) {
            if (plan.released) continue;
            if (plan.until != null && this.now() >= plan.until) {
                plan.released = true;
                for (const room of plan.rooms) {
                    if (!this.manualBlocks.has(room) && !this.inspectionRoom(room)) this.blocked.delete(room);
                }
                this.log(`Inspection hold ended for ${plan.rooms.join(', ')}`);
                continue;
            }
            const occupiedRooms = this.rooms.filter(r => plan.rooms.includes(r.room) && !vacant(r));
            for (const old of occupiedRooms) {
                const booking = [...this.bookings.values()].find(b => guestRoom(b, [old]));
                if (!booking) {
                    this.log(`Inspection: booking details missing for occupant of ${old.room}`);
                    continue;
                }
                const next = chooseRoom(booking, this.rooms, [...this.bookings.values()], this.blocked, this.repairRooms(), this.now());
                if (!next) continue; // Try again when a suitable room becomes free.
                try {
                    await this.assign(booking, next);
                } catch (error) {
                    this.log(`Inspection move failed: ${error.message}`);
                    if (!await this.attempt(() => this.refreshRooms())) return false;
                }
            }
            const ready = plan.rooms.every(number => this.rooms.some(r => r.room === number && vacant(r) && isTrue(r.clean) && !isTrue(r.cleaner_inside)));
            if (ready && !plan.ready) this.log(`Inspection rooms ready: ${plan.rooms.join(', ')}; keeping them blocked.`);
            if (!ready && this.now() >= plan.deadline && !plan.warned) {
                this.log(`Inspection deadline reached; rooms ${plan.rooms.join(', ')} are not all ready.`);
                plan.warned = true;
            }
            plan.ready = ready;
        }
        return true;
    }

    async clean(room) {
        if (!room || !vacant(room) || isTrue(room.clean) || isTrue(room.cleaner_inside)) throw new Error('Room must be dirty and vacant');
        if (this.rooms.filter(r => isTrue(r.cleaner_inside)).length >= 2) throw new Error('Both cleaners are busy');
        if (this.activeRepair?.room === room.room) throw new Error('Room is being repaired');
        await this.api.post('/clean', { room: room.room });
        room.cleaner_inside = true;
        this.log(`Cleaning room ${room.room}`);
    }

    async cleanRooms() {
        const waiting = this.waitingGuests();
        const relocationGuests = [...this.bookings.values()].filter(b => {
            const current = guestRoom(b, this.rooms);
            return current && this.inspectionRoom(current.room);
        });
        const dirty = this.rooms.filter(r => vacant(r) && !isTrue(r.clean) && !isTrue(r.cleaner_inside) && this.activeRepair?.room !== r.room);
        function couldUse(booking, room, blocked, repairs) {
            return suitable(booking, { ...room, clean: true }, blocked, repairs);
        }
        // Plan cleaning before arrivals, using each available room only once.
        const now = this.now();
        const upcoming = [...this.bookings.values()].filter(b => {
            const arrival = minutes(b.arrival_time);
            return !isWaiting(b) && !/cancel|checked.?out|left|depart|no.?show|complete/i.test(String(b.status)) &&
                !guestRoom(b, this.rooms) && arrival != null && arrival >= now && arrival <= now + 120;
        });
        const guests = [...waiting, ...upcoming].sort((a, b) =>
            (a.arrivedAt ?? minutes(a.arrival_time) ?? now) - (b.arrivedAt ?? minutes(b.arrival_time) ?? now));
        const needed = new Map();
        const planned = new Set();
        const repairs = this.repairRooms();
        const bookings = [...this.bookings.values()];
        for (const booking of guests) {
            const candidates = this.rooms.filter(r => !planned.has(r.room) && vacant(r) &&
                (isTrue(r.clean) || isTrue(r.cleaner_inside)));
            let room = chooseRoom(booking, candidates.map(r => ({ ...r, clean: true, cleaner_inside: false })),
                bookings, this.blocked, repairs, now);
            if (!room) {
                const candidates = dirty.filter(r => !planned.has(r.room)).map(r => ({ ...r, clean: true }));
                room = chooseRoom(booking, candidates, bookings, this.blocked, repairs, now);
                if (room) {
                    const arrival = booking.arrivedAt ?? minutes(booking.arrival_time) ?? now;
                    needed.set(room.room, { arrival, id: booking.booking_id });
                }
            }
            if (room) planned.add(room.room);
        }
        // A cleaner needs 30 minutes. Handle inspection work first, then rooms due
        // within one cleaning cycle, before using age to break ordinary ties.
        const urgency = room => {
            if (this.inspectionRoom(room.room)) return 3;
            if (relocationGuests.some(b => couldUse(b, room, this.blocked, repairs))) return 2;
            const job = needed.get(room.room);
            return job && job.arrival <= now + 30 ? 1 : 0;
        };
        const priority = room => {
            const age = now - (this.dirtySince.get(room.room) ?? now);
            if (age >= 200) return 500 + age;
            const job = needed.get(room.room);
            return age + (job ? 300 + Math.max(0, 120 - (job.arrival - now)) : 0);
        };
        dirty.sort((a, b) => urgency(b) - urgency(a) || priority(b) - priority(a));
        for (const room of dirty) {
            if (this.rooms.filter(r => isTrue(r.cleaner_inside)).length >= 2) break;
            try {
                await this.clean(room);
                const job = needed.get(room.room);
                if (job) this.log(`Preparing room ${room.room} for booking (${job.id})`);
            } catch (error) {
                this.log(`Cleaning failed for ${room.room}: ${error.message}`);
                // Recheck cleaner availability next cycle, especially after a timeout.
                break;
            }
        }
    }

    queueRepair(room, urgent = false, at = this.now()) {
        if (!this.rooms.some(r => r.room === room)) return;
        const old = this.repairs.get(room);
        this.repairs.set(room, { room, urgent: urgent || old?.urgent || false, at: Math.min(at, old?.at ?? at) });
    }

    async replyMessages(urgentOnly) {
        const messages = [...this.messages.values()].sort((a, b) => Number(b.intent.safety) - Number(a.intent.safety) || a.at - b.at);
        for (const message of messages) {
            const intent = message.intent;
            if (intent.safety !== urgentOnly) continue;
            if (intent.repair && !message.repairQueued) {
                const room = message.room || guestRoom(this.getBooking(message.booking_id), this.rooms)?.room;
                if (room) {
                    this.queueRepair(room, intent.safety, message.at);
                    message.repairQueued = true;
                }
            }
            if (message.replied) continue;
            await this.attempt(async () => {
                try {
                    await this.api.post('/reply', { message_id: message.message_id, text: intent.text, topics: intent.topics, escalate: intent.escalate });
                } catch (error) {
                    if (!/already.*(replied|answered)|reply.*already/i.test(error.message)) throw error;
                }
                message.replied = true;
                this.log(`Replied to ${message.message_id}: ${intent.topics.join(', ')}`);
            });
        }
    }

    async repairRoomsNow() {
        if (this.activeRepair && this.now() - this.activeRepair.started >= 50) {
            this.log(`No repair completion event for room ${this.activeRepair.room}; check its status`);
            this.activeRepair = null;
        }
        if (this.activeRepair) return;
        const jobs = [...this.repairs.values()].sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.at - b.at);
        const job = jobs.find(j => !isTrue(this.rooms.find(r => r.room === j.room)?.cleaner_inside));
        if (!job) return;
        await this.attempt(async () => {
            try {
                await this.api.post('/repair', { room: job.room });
            } catch (error) {
                if (!error.status) this.activeRepair = { ...job, started: this.now() };
                throw error;
            }
            this.activeRepair = { ...job, started: this.now() };
            this.log(`Repair person sent to room ${job.room}`);
        });
    }

    // Manual commands are handled in the same loop as automatic actions.
    async command(command) {
        const room = this.rooms.find(r => r.room === Number(command.room));
        const selected = this.rooms.filter(r => r.room === Number(command.room) || r.floor === Number(command.floor));
        switch (command.action) {
            case 'block':
            case 'unblock':
            case 'evacuate':
                if (!selected.length) throw new Error('Specify an existing room or floor');
                for (const r of selected) {
                    if (command.action === 'unblock') {
                        this.manualBlocks.delete(r.room);
                        if (!this.inspectionRoom(r.room)) this.blocked.delete(r.room);
                    } else {
                        this.manualBlocks.add(r.room);
                        this.blocked.add(r.room);
                    }
                }
                if (command.action === 'evacuate') {
                    for (const old of selected.filter(r => !vacant(r))) {
                        const booking = [...this.bookings.values()].find(b => guestRoom(b, [old]));
                        if (!booking) throw new Error(`Unknown occupant of ${old.room}`);
                        const candidates = this.rooms.filter(r => !command.targetFloor || r.floor === Number(command.targetFloor));
                        const next = chooseRoom(booking, candidates, [...this.bookings.values()], this.blocked, this.repairRooms(), this.now());
                        if (!next) throw new Error(`No suitable room for ${booking.booking_id}; retry when one is available`);
                        await this.assign(booking, next);
                    }
                }
                break;
            case 'assign': {
                const booking = this.getBooking(command.booking_id);
                if (!booking || (!guestRoom(booking, this.rooms) && !isWaiting(booking))) throw new Error('Guest must have arrived');
                if (!command.reason) throw new Error('Provide a reason for this assignment');
                await this.assign(booking, room);
                break;
            }
            case 'clean': await this.clean(room); break;
            case 'repair':
                if (!room) throw new Error('Unknown room');
                this.queueRepair(room.room, true);
                break;
            default: throw new Error('Unknown action');
        }
        this.log(`Manual action: ${command.action}`);
        return { ok: true };
    }

    enqueue(command) {
        if (!this.running || this.finished) return Promise.reject(new Error('No active hotel day'));
        return new Promise((resolve, reject) => this.commands.push({ command, resolve, reject }));
    }

    async attempt(action) {
        try { await action(); return true; } catch (error) { this.log(`Action failed: ${error.message}`); return false; }
    }

    async tick() {
        // A failed status or report request should not stop all other operations.
        await this.attempt(async () => {
            const status = await this.api.get('/status');
            const state = status.data ?? status;
            if (isTrue(state.finished) || isTrue(state.day_finished) || isTrue(state.is_finished) || isTrue(state.completed) || isTrue(state.is_complete) || /^(finished|complete|completed|ended|day_finished|day_complete)$/i.test(String(state.status ?? state.day_status ?? state.state))) {
                this.finished = true;
                this.log('Hotel day finished');
            }
        });
        if (this.finished) return;

        await this.attempt(() => this.readEvents());
        await this.attempt(() => this.refreshBookings());
        const roomsOk = await this.attempt(() => this.refreshRooms());
        if (!roomsOk) {
            for (const guest of this.waitingGuests()) this.logWaiting(guest, 'room refresh failed; assignment deferred');
        }
        await this.replyMessages(true);

        if (roomsOk) {
            if (!await this.prepareInspections()) return;
            while (this.commands.length) {
                const job = this.commands.shift();
                try {
                    job.resolve(await this.command(job.command));
                } catch (error) {
                    job.reject(error);
                    if (!await this.attempt(() => this.refreshRooms())) return;
                }
            }
            if (!await this.assignArrivals()) return;
            await this.cleanRooms();
        }
        await this.replyMessages(false);
        if (roomsOk) await this.repairRoomsNow();
    }

    async run() {
        this.running = true;
        while (!this.finished) {
            try { await this.tick(); } catch (error) { this.log(error.message); }
            if (!this.finished) await sleep(500);
        }
        this.running = false;
        for (const job of this.commands.splice(0)) job.reject(new Error('Hotel day finished'));
    }
}

module.exports = { HotelBot, bookingFields };
