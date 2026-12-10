const size = { single: 1, double: 2, family: 3 };
const floorNames = { first: 1, ground: 1, second: 2, third: 3, fourth: 4, top: 4 };
const textOf = value => String(value ?? '').toLowerCase();
const isTrue = value => value === true || value === 1 || value === 'true';
const vacant = room => !room.occupied_by || ['none', 'null', 'false', '0'].includes(textOf(room.occupied_by));

function guestRoom(booking, rooms) {
    if (!booking) return null;
    return rooms.find(room => {
        const occupant = room.occupied_by;
        const who = typeof occupant === 'object' && occupant ? occupant.booking_id ?? occupant.id ?? occupant.guest?.name ?? occupant.guest ?? occupant.name : occupant;
        const name = booking.guest?.name ?? booking.guest;
        return !vacant(room) && (String(who) === String(booking.booking_id) ||
            (name && textOf(who) === textOf(name)) ||
            (isTrue(who) && Number(booking.room) === room.room && /^(staying|checked.?in|occupied|in.?house)$/i.test(String(booking.status))));
    });
}

function stepFree(booking) {
    const comment = textOf(booking.comment);
    if (isTrue(booking.step_free)) return true;
    if (/wheelchair|no stairs|cannot climb|can't climb|unable to use stairs|mobility (issues|problems)/.test(comment)) return true;
    return /step[ -]?free/.test(comment) && !/no need for|do not need|don't need/.test(comment);
}

function requiredSize(booking) {
    const bookedSize = size[textOf(booking.room_type)];
    if (!bookedSize) return 0;

    const comment = textOf(booking.comment);
    if (/\b(?:bigger|larger)\s+(?:bed|room)\b/.test(comment)) {
        return Math.min(3, bookedSize + 1);
    }

    return bookedSize;
}

function fitsGuest(booking, room) {
    const minimumSize = requiredSize(booking);
    return Boolean(minimumSize && size[room.type] >= minimumSize &&
        (!stepFree(booking) || room.floor === 1));
}

function suitable(booking, room, blocked = new Set(), repairs = new Set()) {
    return fitsGuest(booking, room) && vacant(room) && isTrue(room.clean) &&
        !isTrue(room.cleaner_inside) && !blocked.has(room.room) && !repairs.has(room.room);
}

function roomScore(booking, room, bookings, rooms, now) {
    const comment = textOf(booking.comment);
    let score = 100 - 15 * (size[room.type] - size[textOf(booking.room_type)]);
    if (room.floor === 1 && !stepFree(booking)) score -= 25;

    for (const match of comment.matchAll(/\b(?:floor\s*([1-4])|([1-4](?:st|nd|rd|th)?|first|ground|second|third|fourth|top)\s+floor)\b/g)) {
        const floor = Number(match[1] || floorNames[match[2]] || parseInt(match[2], 10));
        const before = comment.slice(Math.max(0, match.index - 25), match.index);
        const avoid = /(?:avoid|not|no|except|away from)\s+(?:the\s+)?$/.test(before);
        if (room.floor === floor) score += avoid ? -100 : 80;
    }

    for (const match of comment.matchAll(/\broom\s*#?\s*([1-4]0[1-5])\b/g)) {
        const before = comment.slice(Math.max(0, match.index - 25), match.index);
        const requested = Number(match[1]);
        if (/away from|far from|not near/.test(before)) {
            score += Math.abs(room.floor - Math.floor(requested / 100)) * 15;
        } else if (/near|next to|same floor as|close to|beside/.test(before)) {
            score += 60 - 20 * Math.abs(room.floor - Math.floor(requested / 100)) - 3 * Math.abs(room.room % 100 - requested % 100);
        } else if (room.room === requested) {
            score += /(?:avoid|not|no|except)\s+(?:the\s+)?$/.test(before) ? -120 : 120;
        }
    }

    if (/higher floor|high floor|upper floor|upstairs/.test(comment)) score += room.floor * 12;
    if (/lower floor|low floor|downstairs/.test(comment)) score -= room.floor * 12;
    if (/quiet|light sleeper|peaceful/.test(comment)) score += room.floor * 3;
    const type = comment.match(/(?:need|require|prefer|would like|must have)\s+(?:a\s+)?(single|double|family)\s+room/);
    if (type && size[room.type] < size[type[1]]) score -= 70;

    for (const other of bookings) {
        const name = textOf(other.guest?.name ?? other.guest);
        if (!name || other === booking || !comment.includes(name)) continue;
        const otherRoom = guestRoom(other, rooms);
        if (otherRoom && /near|next to|same floor|close to|beside|away from/.test(comment)) {
            const distance = Math.abs(room.floor - otherRoom.floor) * 10 + Math.abs(room.room % 100 - otherRoom.room % 100);
            score += /away from|far from|not near/.test(comment) ? distance * 2 : 60 - distance * 3;
        }
    }
    // Preserve scarce room types and accessible rooms for known upcoming arrivals.
    for (const other of bookings) {
        if (other === booking || guestRoom(other, rooms)) continue;
        if (/cancel|checked.?out|left|depart|no.?show/i.test(String(other.status))) continue;
        const time = String(other.arrival_time ?? '').match(/(\d{1,2}):(\d{2})/);
        const arrival = time ? Number(time[1]) * 60 + Number(time[2]) : null;
        if (arrival == null || now == null || arrival < now || arrival > now + 120) continue;
        if (room.floor === 1 && !stepFree(booking) && stepFree(other)) score -= 12;
        if (size[room.type] > size[textOf(booking.room_type)] && room.type === textOf(other.room_type)) score -= 8;
    }
    return score;
}

function chooseRoom(booking, rooms, bookings, blocked, repairs, now) {
    const available = rooms.filter(room => suitable(booking, room, blocked, repairs));
    if (available.length < 2) return available[0];

    // If another guest has only one suitable room, use an alternative when possible.
    const needed = new Set();
    for (const other of bookings) {
        if (String(other.booking_id) === String(booking.booking_id) || guestRoom(other, rooms)) continue;
        const status = textOf(other.status);
        if (/cancel|checked.?out|left|depart|no.?show|complete/.test(status)) continue;
        const time = String(other.arrival_time ?? '').match(/(\d{1,2}):(\d{2})/);
        const arrival = time ? Number(time[1]) * 60 + Number(time[2]) : null;
        const waiting = /arrived|waiting|check.?in.?pending/.test(status);
        if (!waiting && (arrival == null || now == null || arrival < now || arrival > now + 120)) continue;
        const choices = rooms.filter(room => suitable(other, room, blocked, repairs));
        if (choices.length === 1) needed.add(choices[0].room);
    }
    const alternatives = available.filter(room => !needed.has(room.room));
    const candidates = alternatives.length ? alternatives : available;
    return candidates.sort((a, b) => roomScore(booking, b, bookings, rooms, now) - roomScore(booking, a, bookings, rooms, now))[0];
}

module.exports = { vacant, guestRoom, fitsGuest, stepFree, suitable, chooseRoom, isTrue };
