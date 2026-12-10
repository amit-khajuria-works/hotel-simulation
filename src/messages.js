function classify(text) {
    const message = String(text).toLowerCase();
    const topics = [];
    const replies = [];

    const safety = /unsafe|danger|injur|hurt|hazard|emergency|fire|smoke|gas leak|burning|spark|shock|exposed wir|broken glass|slippery|flood|cannot lock|can't lock|won.t lock|security|intruder|loose railing/.test(message);
    const refund = /refund|money back|reimburse|compensat|return my money/.test(message);
    const equipment = /\b(ac|air condition\w*|heater|heating|shower|toilet|sink|tap|water|wi-fi|wifi|internet|tv|light\w*|socket|door|window|lock|fan|bed|fridge|kettle|drain|power|electricity)\b/.test(message);
    const broken = /broken|not working|doesn.t work|won.t work|stopped working|leak|blocked|clogged|overflow|faulty|no hot water|no water|no power|no heating|not cooling|won.t (flush|lock|open|close|turn on)|too hot|too cold|flicker|damaged|loose|repair|fix/.test(message);
    const repair = (equipment && broken) || /broken glass|exposed wir|sparks|gas leak|electrical shock/.test(message);

    function add(topic, reply) {
        topics.push(topic);
        replies.push(reply);
    }

    if (repair || /dirty|unclean|stain|mould|mold|towels|clean sheets|housekeeping|bedbugs/.test(message)) {
        add('room_problem', repair ? 'Sorry about the problem. I will arrange a repair inspection.' : 'Sorry about the room condition. Thank you for reporting it.');
    }
    if (/noise|noisy|loud|shouting|music|banging|can.t sleep/.test(message)) {
        add('noise', 'Sorry about the disturbance. Please let us know where the noise is coming from.');
    }
    if (/late arrival|arriv\w* (late|later|after)|late check|running late|delay|won.t arrive until|arriv\w* (at|around) (?:[89]|1[01])\s*pm/.test(message)) {
        add('late_arrival', 'Thank you for the update. We will prepare for your arrival.');
    }
    if (/early check|check[ -]?in (early|earlier|before|now)|arriv\w* (early|earlier|before)|room ready early/.test(message)) {
        add('early_checkin', 'Early check-in depends on a suitable clean room being available.');
    }
    if (refund) add('refund', 'Your request is being escalated to the manager. Only the manager can approve a refund.');
    if (/lost|left behind|left my|left our|forgot|missing (wallet|phone|passport|bag)|can.t find/.test(message)) {
        add('lost_property', 'Please tell us what you lost and where you last saw it.');
    }
    if (safety) add('safety', 'Please stay away from the hazard. I am escalating this to the manager urgently.');
    if (!topics.length || /what time|where (is|are|can)|how (do|can|much)|is there|do you have|breakfast|parking|password/.test(message)) {
        add('question', 'Thank you for asking. Reception can confirm the details.');
    }
    return { topics, text: replies.join(' '), escalate: refund || safety, repair, safety };
}

module.exports = { classify };
