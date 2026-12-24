/**
 * Chat, as the three portals run it.
 *
 * **Nothing from Stream is ever put into Alpine's state.** A Stream channel
 * holds a reference to the client, which holds every channel, which holds the
 * client: handed to a reactive proxy it becomes a structure that cannot be
 * walked, and the first render effect that touches it throws — quietly, inside
 * Alpine, leaving an empty screen and no clue. So the client and the channels
 * live in this module, and what the interface sees is a plain snapshot of them.
 *
 * That is also the right shape on its own: the interface should depend on what
 * it draws, not on a vendor's object graph.
 */

import * as noise from './sound.js';

/*
 * Where the server's half of chat lives.
 *
 * **Defaults, not constants.** A portal can mount these somewhere else — one
 * whose audience signs in on its own guard needs them behind that guard's
 * middleware, which means its own prefix — and says so on the dock element.
 * Read once here, so a page that says nothing is the portal every portal was.
 */
const ENDPOINTS = {
    token: '/chat/token',
    directory: '/chat/directory',
    person: '/chat/person',
    abilities: '/chat/abilities',
    channels: '/chat/channels',
    direct: '/chat/direct',
    members: '/chat/channels/members',
    destroy: '/chat/channels/destroy',
};

{
    const root = document.querySelector('[data-chat-endpoints]');
    if (root) {
        try {
            Object.assign(ENDPOINTS, JSON.parse(root.dataset.chatEndpoints));
        } catch (e) {
            // Keep the defaults: a bad attribute must not take chat down with it.
        }
    }
}

const DOCK_LIMIT = 3;
const OPEN_KEY = 'revun.chat.open';

/**
 * How many messages a conversation opens with, and how many a scroll up adds.
 *
 * One number for both because they answer the same question -- how much is
 * worth one request -- and because they were two numbers before: the list
 * asked for forty and `watch()` was left on Stream's own default of
 * twenty-five, so a conversation started from the directory opened with less
 * history than the same conversation opened from the list.
 */
const PAGE = 40;

/** Outside Alpine, on purpose — see the note above. */
let client = null;
const channels = new Map();

/**
 * Proving the request came from the page and not from another site.
 *
 * Both forms, because three portals lay their pages out three ways: the meta
 * tag when the layout renders one, and Laravel's own XSRF-TOKEN cookie when it
 * does not — this portal's layout does not, and the package cannot make every
 * portal add one before chat will post anything.
 */
export function headers() {
    const meta = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') ?? '';
    const cookie = document.cookie.split('; ').find((pair) => pair.startsWith('XSRF-TOKEN='));

    return {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        ...(meta ? { 'X-CSRF-TOKEN': meta } : {}),
        ...(cookie ? { 'X-XSRF-TOKEN': decodeURIComponent(cookie.slice('XSRF-TOKEN='.length)) } : {}),
    };
}

/** A POST whose refusal carries the server's own words, for a dialog to show. */
async function tell(url, payload) {
    const response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: headers(),
        body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => ({}));

    if (!response.ok) throw new Error(body.message || 'That did not work. Try again in a moment.');

    return body;
}

async function ask(url, options = {}) {
    const response = await fetch(url, {
        credentials: 'same-origin',
        headers: headers(),
        ...options,
    });

    if (!response.ok) {
        throw new Error(`${options.method ?? 'GET'} ${url} answered ${response.status}`);
    }

    return response.json();
}

/**
 * After the page somebody asked for has finished.
 *
 * `requestIdleCallback` where there is one; a timeout where there is not,
 * which is Safari. Either way the work happens -- it simply stops competing
 * with the page for the first second of it.
 */
function whenIdle(work) {
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(work, { timeout: 4000 });
    } else {
        setTimeout(work, 1200);
    }
}

/**
 * A web address somebody typed, made into one they can press.
 *
 * **The escaping comes first and the linking second, and the order is the
 * whole of the safety.** This builds HTML out of something a colleague typed,
 * so every angle bracket and quote is turned into an entity before anything
 * is wrapped in an anchor — link first and escape after and the escaping eats
 * the anchors; skip the escaping and a message is a place to put a script tag.
 *
 * Only `http` and `https` become links. `javascript:` is a URL too, and a
 * chat message is exactly where somebody would try one.
 */
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escaped(text) {
    return String(text ?? '').replace(/[&<>"']/g, (character) => ESCAPES[character]);
}

/*
 * Trailing punctuation is not part of the address. "Look at https://x.com/a."
 * ends in a full stop belonging to the sentence, and a bracket at the end is
 * only part of the link if one was opened inside it.
 */
function trimmed(url) {
    let end = url.length;

    while (end > 0 && '.,;:!?'.includes(url[end - 1])) end--;

    /*
     * A closing bracket belongs to the sentence only where nothing opened it
     * inside the address: "(see https://x.com/a)" ends the link before the
     * bracket, and `/wiki/Foo_(bar)` does not. Counted rather than assumed —
     * stripping every trailing bracket breaks every Wikipedia address there
     * is.
     */
    while (end > 0 && url[end - 1] === ')') {
        const so_far = url.slice(0, end);
        const opens = so_far.split('(').length - 1;
        const closes = so_far.split(')').length - 1;

        if (opens >= closes) break;

        end--;
    }

    return url.slice(0, end);
}

function linkify(text) {
    /* `www.` without a scheme is how most people write an address down. */
    return escaped(text).replace(/\b(?:https?:\/\/|www\.)[^\s<]+/gi, (match) => {
        const url = trimmed(match);
        const rest = match.slice(url.length);
        const href = /^www\./i.test(url) ? `https://${url}` : url;

        return `<a class="rc-link" href="${href}" target="_blank" rel="noopener noreferrer">${url}</a>${rest}`;
    });
}

/*
 * **Reactions are whatever emoji was picked, stored as its code points.**
 *
 * Stream keeps a reaction as a `type` string and nothing else: it has no list
 * of emoji and no picker. And it takes only letters, digits, `_`, `-` and `.`
 * in that string — the emoji character itself is refused (`reaction.type is
 * not valid`). So the type is the emoji's code points in hex, `u1f44d` for 👍,
 * which turns back into the character with no lookup table. The variation
 * selector stays: without it ❤️ comes back as a plain black ❤.
 *
 * The handful of words Stream's own mobile kits send (`like`, `love`, …) are
 * drawn as the emoji they mean, so a reaction made elsewhere still reads.
 */
const NAMED_REACTIONS = { like: '👍', love: '❤️', haha: '😂', wow: '😮', sad: '😢', angry: '😠' };

function reactionType(emoji) {
    if (/^[\w.-]+$/.test(emoji)) return emoji;

    return `u${[...emoji]
        .map((character) => character.codePointAt(0))
        .map((point) => point.toString(16))
        .join('-')}`;
}

function reactionEmoji(type) {
    if (NAMED_REACTIONS[type]) return NAMED_REACTIONS[type];

    if (/^u[0-9a-f]{2,6}(?:-[0-9a-f]{2,6})*$/.test(type)) {
        try {
            return String.fromCodePoint(...type.slice(1).split('-').map((hex) => parseInt(hex, 16)));
        } catch {
            /* Not code points after all: draw the word. */
        }
    }

    return type;
}

/** The reactions under one message, in the order they first appeared. */
function reactionsOf(message, me) {
    const groups = message.reaction_groups
        ?? Object.fromEntries(Object.entries(message.reaction_counts ?? {}).map(([type, count]) => [type, { count }]));
    const mine = new Set((message.own_reactions ?? []).map((reaction) => reaction.type));
    const latest = message.latest_reactions ?? [];

    return Object.entries(groups)
        .filter(([, group]) => (group?.count ?? 0) > 0)
        .map(([type, group]) => ({
            type,
            emoji: reactionEmoji(type),
            count: group.count,
            mine: mine.has(type),
            first: group.first_reaction_at ? new Date(group.first_reaction_at).getTime() : 0,
            /* Who, for the hover. Stream sends the latest few, not everybody. */
            who: latest
                .filter((reaction) => reaction.type === type)
                .map((reaction) => (reaction.user_id === me || reaction.user?.id === me
                    ? 'You'
                    : (reaction.user?.name ?? reaction.user_id ?? 'Someone')))
                .slice(0, 10),
        }))
        .sort((a, b) => a.first - b.first);
}

/*
 * **The full emoji picker, one for the page, loaded on first use.**
 *
 * `emoji-mart` and its data are a few hundred kilobytes, so they are fetched
 * the first time somebody opens the picker rather than with every page —
 * the same rule `stream-chat` itself follows. It belongs to the portal's
 * `package.json`, like `stream-chat`, because the portal is what builds.
 *
 * It is laid over the page (`position: fixed` on `body`) rather than inside
 * the conversation, because a chat box clips what overflows it.
 */
let openPicker = null;

function closeEmojiPicker() {
    openPicker?.();
    openPicker = null;
}

async function pickEmoji(anchor, onPick) {
    closeEmojiPicker();

    const [{ Picker }, { default: data }] = await Promise.all([
        import('emoji-mart'),
        import('@emoji-mart/data'),
    ]);

    const holder = document.createElement('div');
    holder.className = 'rc-picker';

    const close = () => {
        holder.remove();
        document.removeEventListener('keydown', onKey, true);
    };
    const onKey = (event) => {
        if (event.key === 'Escape') {
            event.stopPropagation();
            closeEmojiPicker();
        }
    };

    holder.appendChild(new Picker({
        data,
        theme: 'light',
        previewPosition: 'none',
        skinTonePosition: 'search',
        perLine: 8,
        maxFrequentRows: 2,
        autoFocus: true,
        onEmojiSelect: (emoji) => {
            closeEmojiPicker();
            onPick(emoji.native);
        },
        onClickOutside: () => closeEmojiPicker(),
    }));

    document.body.appendChild(holder);
    document.addEventListener('keydown', onKey, true);
    openPicker = close;

    /* Above the button where there is room, otherwise below; never off the
       side of the window. Measured once it has drawn. */
    requestAnimationFrame(() => {
        const at = anchor.getBoundingClientRect();
        const box = holder.getBoundingClientRect();
        const gap = 6;
        const top = at.top - box.height - gap >= 8 ? at.top - box.height - gap : Math.min(at.bottom + gap, window.innerHeight - box.height - 8);
        const left = Math.min(Math.max(8, at.right - box.width), window.innerWidth - box.width - 8);

        holder.style.top = `${Math.max(8, top)}px`;
        holder.style.left = `${left}px`;
        holder.style.visibility = 'visible';
    });
}

function initialsOf(name) {
    return (name || '?')
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => part.charAt(0).toUpperCase())
        .join('');
}

export function registerChat(Alpine) {
    /*
     * A browser grants sound to a page somebody has touched, so the first
     * touch anywhere is what chat waits for. Asked for now rather than when
     * the first message lands, because by then it is already too late to be
     * heard.
     */
    noise.unlock();

    /** People as the details list draws them, the caller last. */
    function peopleOf(users, me, seesMembers) {
        return users
            .filter((user) => seesMembers || user.id === me)
            .map((user) => ({
                id: user.id,
                name: user.name || user.id,
                image: user.image ?? null,
                email: user.email ?? null,
                online: !!user.online,
                you: user.id === me,
            }))
            .sort((a, b) => (a.you === b.you ? a.name.localeCompare(b.name) : a.you ? 1 : -1));
    }

    /** A conversation, as the interface needs it: strings, numbers and booleans. */
    function snapshot(channel, me) {
        const members = Object.values(channel.state?.members ?? {})
            .map((member) => member.user)
            .filter(Boolean);

        const others = members.filter((user) => user.id !== me);

        /* A deleted message is not the last thing anybody said, so it is not
           the preview either — otherwise a conversation reads "This message
           was deleted" long after that stopped being the news. */
        const said = (channel.state?.messages ?? []).filter((message) => message.type !== 'deleted');
        const last = said[said.length - 1];
        const unread = channel.countUnread?.() ?? 0;

        /* How busy it is, not how recent: the messages in the window we hold
           over the days that window spans. It is the window and not all of
           history, which is why the sort it feeds is called "most active" and
           not "frequent" — we can honestly measure the first. */
        const from = said[0] ? new Date(said[0].created_at).getTime() : 0;
        const to = last ? new Date(last.created_at).getTime() : 0;
        const days = Math.max(1, (to - from) / 86400000);

        /* Whether the caller made it: only they are offered Remove, and
           the server asks Stream the same question before doing it. */
        const mine = (channel.data?.created_by?.id ?? channel.data?.created_by_id ?? null) === me;

        /*
         * **Who is in a channel or a group is its maker's to see.** Anybody
         * else in it reads the messages and the count, never the list of who
         * else is there or their addresses — a room of trainees is a room of
         * strangers to one another. A conversation of two is not a room: the
         * other person is who it is with, and stays on show.
         */
        const seesMembers = mine || (channel.type !== 'team' && members.length <= 2);

        return {
            cid: channel.cid,
            type: channel.type,
            id: channel.id,
            name: channel.data?.name ?? null,
            title: channel.data?.name || others.map((user) => user.name || user.id).join(', ') || 'Empty conversation',
            image: channel.data?.image ?? (others.length === 1 ? (others[0].image ?? null) : null),
            /* Stream sends at most a hundred members with a channel, so the
               count is its own `member_count` — a group of 145 read as 100. */
            members: Math.max(channel.data?.member_count ?? 0, members.length),
            /* Who they are, not how many. A channel that says "2 members" and
               cannot say which two is telling somebody to go and ask. Past a
               hundred, `loadAllMembers()` fills in the rest. */
            people: peopleOf(members, me, seesMembers),
            mine,
            seesMembers,
            /* Everybody but the caller: who a call has to ring. */
            memberIds: others.map((user) => user.id),
            online: others.some((user) => user.online),
            other: others[0]?.name ?? null,
            email: others.length === 1 ? (others[0].email ?? null) : null,
            unread,
            /* Somebody's own pin, kept by Stream against their membership, so
               it follows them to their phone rather than living in this tab. */
            pinned: !!channel.state?.membership?.pinned_at,
            activity: said.length / days,
            preview: last
                ? (last.user?.id === me ? 'You: ' : '') + (last.text || (last.attachments?.length ? 'Sent a file' : ''))
                : 'No messages yet',
            at: channel.state?.last_message_at ? new Date(channel.state.last_message_at).getTime() : 0,
        };
    }

    /**
     * Who else has read up to this point in the conversation.
     *
     * Stream keeps `channel.state.read` as a mark per person — the moment they
     * last read — rather than a flag per message, which is the right shape:
     * reading is a position in a conversation, not an opinion about each line.
     * So "seen" is everybody whose mark is at or past this message.
     *
     * Only other people count. Your own mark moves the instant you send, and a
     * message that says it has been seen because you sent it is a lie with a
     * tick next to it.
     */
    function marksFor(channel, message, me, field) {
        const at = message.created_at ? new Date(message.created_at).getTime() : null;

        if (at === null) {
            return 0;
        }

        return Object.values(channel?.state?.read ?? {}).filter((mark) => {
            if ((mark.user?.id ?? mark.user_id) === me) return false;

            const when = mark[field] ? new Date(mark[field]).getTime() : 0;

            return when >= at;
        }).length;
    }

    /** What somebody is called in a line of conversation: the first word of it. */
    function shortNameOf(name) {
        const first = String(name ?? '').trim().split(/\s+/)[0];

        return first === '' ? String(name ?? '') : first;
    }

    /** Sent, delivered or read: how far one of your own messages got. */
    function receiptFor(channel, message, me) {
        const others = Math.max(Object.keys(channel?.state?.members ?? {}).length - 1, 1);

        if (marksFor(channel, message, me, 'last_read') >= others) {
            return 'read';
        }

        if (marksFor(channel, message, me, 'last_delivered_at') >= others) {
            return 'delivered';
        }

        return 'sent';
    }

    /** One message, flattened to what a row draws. */
    function messageOf(message, me, channel = null) {
        return {
            id: message.id,
            text: message.text ?? '',
            deleted: message.type === 'deleted',
            mine: message.user?.id === me,
            /* Only worked out for your own: nobody needs telling that they
               have read the message they are looking at. */
            /*
             * How far your own message got, worked out per message rather than
             * once for the conversation: a mark at the foot of the list sits
             * under whatever came last, so the moment somebody replied it was
             * reading as a mark on *their* message.
             *
             * All three mean everybody in the room. One person out of eight
             * having read it is not a blue tick.
             */
            receipt: message.user?.id === me && channel ? receiptFor(channel, message, me) : null,
            reactions: reactionsOf(message, me),
            userId: message.user?.id ?? null,
            /* The whole name, which is what the initials are taken from. */
            userName: message.user?.name ?? message.user?.id ?? 'Someone',
            /*
             * And the short one, which is what gets written above every
             * message. In a direct conversation the header already says who
             * you are talking to, so the full name over each line is the same
             * eighteen characters again; in a room a first name is what people
             * call each other anyway. Your own says "You" — a name nobody uses
             * for themselves, repeated down a column of their own messages.
             */
            userLabel: message.user?.id === me
                ? 'You'
                : shortNameOf(message.user?.name ?? message.user?.id ?? 'Someone'),
            userImage: message.user?.image ?? null,
            at: message.created_at ? new Date(message.created_at).getTime() : Date.now(),
            /* A message with replies is the top of a thread, and the count is
               what the line under it offers to open. */
            replies: message.reply_count ?? 0,
            parentId: message.parent_id ?? null,
            /*
             * **Only what somebody actually attached.**
             *
             * Stream scrapes any address in a message and hands back what the
             * page says about itself: a title and an `og:image`, which for
             * most sites is a logo sized for a social card. Drawn under a
             * one-line message it is a picture of the company, the same one
             * every time, saying nothing the sentence had not — and for a
             * link behind a sign-in it describes the sign-in screen rather
             * than the page.
             *
             * The address in the text is already a real link (see `linkify`),
             * which is all a link needs to be. So the scrape is dropped and
             * `og_scrape_url` is what identifies it: a file somebody chose to
             * send never has one.
             */
            attachments: (message.attachments ?? [])
                .filter((attachment) => !attachment.og_scrape_url)
                .map((attachment) => ({
                    kind: attachment.type === 'image' ? 'image' : 'file',
                    url: attachment.image_url ?? attachment.asset_url ?? null,
                    title: attachment.title ?? attachment.fallback ?? 'File',
                })),
        };
    }

    Alpine.store('chat', {
        ready: false,
        /** Every member of a big channel, once the details list asked (`loadAllMembers`). */
        fullMembers: {},
        failed: null,
        me: null,
        abilities: {},

        /** The one connection attempt, and the session it was made with. */
        connecting: null,
        session: null,

        /** Plain snapshots, newest first. */
        conversations: [],
        unread: 0,

        /** Messages by cid, also plain. */
        messages: {},

        /**
         * Whether a conversation has a page above the one held, by cid.
         *
         * It cannot be read off the snapshot -- forty messages held means
         * either that forty exist or that four hundred do -- and it is not
         * ours to work out: Stream's client keeps the answer per conversation,
         * from the size of the page it asked for against the size it got.
         * This is that answer, copied out, because `channel.state` is the
         * vendor's object graph and never goes into Alpine's. See the top.
         */
        moreAbove: {},

        /** And which of them have a request for it in flight. */
        loadingAbove: {},

        /** Conversations with a floating box open. */
        open: [],

        /** Conversations currently drawn on screen, by cid. */
        watching: {},

        /**
         * How many unread messages each conversation holds.
         *
         * Kept here rather than asked of the channel. `channel.countUnread()`
         * answers from the read state the channel was handed when it was
         * queried, and a channel the browser is already watching is never
         * handed a new one — it answers nought while Stream's own event says
         * two. The event and `getUnreadCount()` are the authority; this is
         * where their answer is kept.
         */
        unreadOf: {},

        /** What the page is showing. */
        active: null,

        /**
         * Pins pressed since the page loaded, by cid.
         *
         * The truth is the membership `snapshot()` reads, which is Stream's and
         * therefore the same on somebody's phone. This map is what has been
         * pressed here, and it wins over that truth until the next query — so
         * a pin moves when it is pressed rather than a round trip later.
         */
        pinnedOf: {},

        /** Threads this person is in, flattened to what a row draws. */
        threads: [],
        threadsReady: false,

        /** The thread being read, if any. */
        thread: null,

        /**
         * Whether chat makes a noise, which is this browser's business.
         *
         * Not a portal setting and not a column on the user: somebody in an
         * open-plan office turns it off for the afternoon, and somebody at
         * home wants it on, and they are the same person on two machines. It
         * lives in `localStorage`, so the answer stays with the machine that
         * was asked.
         */
        sound: ! noise.muted(),

        toggleSound() {
            this.sound = ! this.sound;
            noise.mute(! this.sound);
        },

        /**
         * The picture somebody is looking at, full screen.
         *
         * **One viewer for the whole of chat, held here rather than in the
         * component that opened it.** A picture opened from a floating box has
         * to cover the page, not sit inside a three-hundred-pixel window — and
         * the same picture opened from the full chat is the same experience.
         * A viewer per conversation would be a dozen of them, each clipped by
         * whatever it was drawn inside.
         */
        viewing: null,

        view(file, message) {
            this.viewing = {
                url: file.url,
                title: file.title,
                cid: message?.cid ?? null,
                messageId: message?.id ?? null,
                mine: !! message?.mine,
            };
        },

        unview() {
            this.viewing = null;
        },

        /**
         * Saving it, rather than navigating to it.
         *
         * `download` on an anchor is ignored across origins, and the files are
         * on Stream's CDN — so the attribute alone turns Save into Leave The
         * Page. Fetched as a blob it is genuinely saved; where that is refused
         * (no CORS headers, an expired link) opening it is better than a
         * button that does nothing.
         */
        async save() {
            const file = this.viewing;

            if (file === null) return;

            try {
                const response = await fetch(file.url, { mode: 'cors' });

                if (! response.ok) throw new Error('refused');

                const blob = await response.blob();
                const href = URL.createObjectURL(blob);
                const anchor = document.createElement('a');

                anchor.href = href;
                anchor.download = file.title || 'image';
                document.body.appendChild(anchor);
                anchor.click();
                anchor.remove();

                URL.revokeObjectURL(href);
            } catch {
                window.open(file.url, '_blank', 'noopener');
            }
        },

        /** Deleting the message the picture came in, which closes the viewer. */
        async unsend() {
            const file = this.viewing;

            if (file === null || ! file.mine || ! file.cid || ! file.messageId) return;

            this.unview();
            await this.remove(file.cid, file.messageId);
        },

        /**
         * Connecting, once.
         *
         * The dock and the page both ask for it — the dock is in the layout and
         * the page is on the page — and the guard has to hold from the first
         * call, not from the first answer. Checking a client that only exists
         * after the round trip lets both through, and then the same person
         * connects twice and every request is made twice.
         */
        connect() {
            this.connecting ??= this.begin().catch((error) => {
                this.failed = error.message ?? 'Chat could not start.';
            });

            return this.connecting;
        },

        async begin() {
            /*
             * Stream's client is fetched here rather than imported at the top,
             * for the same reason as the call client: imported normally it is
             * part of the bundle every page loads, and chat is not what
             * somebody opening a contact record is waiting for.
             */
            const [{ StreamChat }, session] = await Promise.all([
                import('stream-chat'),
                ask(ENDPOINTS.token, { method: 'POST' }),
            ]);

            /* Kept so the call client does not go and ask for a second one. */
            this.session = session;

            client = StreamChat.getInstance(session.api_key);
            this.me = session.user_id;

            await client.connectUser(session.user, session.token);

            /* What somebody may do and what they are already in are two
               different questions; asking them one after the other adds a
               round trip to a screen that is still saying "Connecting". */
            const [abilities, list] = await Promise.all([
                ask(ENDPOINTS.abilities),
                client.queryChannels(
                    { members: { $in: [this.me] } },
                    [{ last_message_at: -1 }],
                    { watch: true, state: true, limit: 30, message_limit: PAGE },
                ),
            ]);

            this.abilities = abilities;

            list.forEach((channel) => this.hold(channel));

            await this.syncUnread();

            this.refresh();
            this.listen();

            this.ready = true;
            this.active ??= this.conversations[0]?.cid ?? null;
            this.restoreOpen();

            /*
             * Build the call client while nobody is waiting -- but genuinely
             * while nobody is waiting. It has to exist before a call comes in,
             * or the phone never rings; it does not have to exist before the
             * page somebody actually asked for has finished drawing.
             */
            whenIdle(() => Alpine.store('calls')?.ready?.().catch(() => {}));

            this.economise();
        },

        /**
         * **One connection per browser while nobody is looking, not one per tab.**
         *
         * Every tab of a portal used to hold its own socket to Stream for as
         * long as it stayed open, so somebody with ten tabs was ten concurrent
         * connections all day — and that is what the plan is billed on.
         *
         * Stream's own advice is `closeConnection()` when the app is in the
         * background and `openConnection()` when it is back, and that is what
         * happens here, with one rule on top so nothing is missed: **a hidden
         * tab only lets go when another tab of the same portal is still
         * connected** — one somebody is looking at, or, among the hidden ones,
         * the oldest. So a message still makes a sound and a call still rings
         * with every tab in the background, from exactly one of them.
         *
         * The tabs tell each other over `BroadcastChannel`. A browser without
         * it keeps every tab connected, which is how it always was.
         */
        economise() {
            const HIDDEN_FOR = 2 * 60 * 1000;
            const STALE = 90 * 1000;
            const me = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            const peers = new Map();
            const bus = typeof BroadcastChannel === 'function' ? new BroadcastChannel('revun-chat-connection') : null;
            let connected = true;
            let timer = null;

            const visible = () => document.visibilityState === 'visible';
            const say = (extra = {}) => bus?.postMessage({ id: me, visible: visible(), connected, at: Date.now(), ...extra });

            /* Somebody else is holding the line: a visible tab, or an older hidden one. */
            const covered = () => [...peers.values()].some((peer) => peer.connected
                && Date.now() - peer.at < STALE
                && (peer.visible || peer.id < me));

            const rest = async () => {
                timer = null;

                const calls = Alpine.store('calls');

                /* Never in the middle of a call somebody is on. */
                if (visible() || !connected || !covered() || calls?.state) return;

                connected = false;
                say();
                await client.closeConnection().catch(() => {});

                /* The call client holds a socket of its own; it is rebuilt on the way back. */
                if (calls?.client) {
                    const video = calls.client;

                    calls.client = null;
                    calls.building = null;
                    video.disconnectUser?.().catch?.(() => {});
                }
            };

            const wake = async () => {
                if (connected) return;

                connected = true;
                say();

                try {
                    await client.openConnection();
                } catch {
                    /* The client retries on its own from here. */
                }

                /* What arrived while this tab was not listening. */
                channels.forEach((channel) => this.hold(channel));
                await this.syncUnread();
                this.refresh();

                whenIdle(() => Alpine.store('calls')?.ready?.().catch(() => {}));
            };

            const later = () => {
                clearTimeout(timer);
                timer = visible() ? null : setTimeout(rest, HIDDEN_FOR);
            };

            if (bus) {
                bus.onmessage = ({ data }) => {
                    if (!data?.id || data.id === me) return;

                    if (data.bye) {
                        peers.delete(data.id);
                    } else {
                        peers.set(data.id, data);
                    }

                    if (data.ask) say();

                    /* The tab that was holding the line has gone: take it back. */
                    if (!connected && !covered()) wake();
                };
            }

            document.addEventListener('visibilitychange', () => {
                say();

                if (visible()) {
                    clearTimeout(timer);
                    timer = null;
                    wake();
                } else {
                    later();
                }
            });

            setInterval(() => {
                say();

                if (!connected && !covered()) wake();
                else if (connected && !visible() && !timer) later();
            }, 30 * 1000);

            /* Let go straight away when the page goes, rather than when Stream notices. */
            window.addEventListener('pagehide', () => {
                bus?.postMessage({ id: me, bye: true });
                client.closeConnection().catch(() => {});
            });

            /* Back from the browser's page cache, which `pagehide` let go of. */
            window.addEventListener('pageshow', (event) => {
                if (!event.persisted) return;

                connected = false;
                wake();
            });

            say({ ask: true });
            later();
        },

        /** Keep the real channel here, out of anything reactive. */
        hold(channel) {
            channels.set(channel.cid, channel);

            this.messages[channel.cid] = (channel.state?.messages ?? [])
                .filter((message) => message.type !== 'deleted')
                .map((message) => messageOf(message, this.me, channel));

            this.moreAbove = {
                ...this.moreAbove,
                [channel.cid]: !! channel.state?.messagePagination?.hasPrev,
            };
        },

        /**
         * The page above the one on screen.
         *
         * Stream is asked for the messages before the oldest one held, and
         * puts them into the channel's own state -- so the snapshot is rebuilt
         * from that state by the same `hold()` an arriving message goes
         * through, and there is one path for "the list changed" rather than
         * two that have to agree.
         *
         * Answers how many arrived, because the caller is holding a reading
         * position open and has nothing to put back if nothing came.
         */
        async earlier(cid) {
            const channel = this.raw(cid);

            if (! channel || this.loadingAbove[cid] || ! this.moreAbove[cid]) {
                return 0;
            }

            /* Held in ascending order, so the first one held is the oldest. */
            const oldest = channel.state?.messages?.[0]?.id ?? null;

            if (oldest === null) {
                return 0;
            }

            this.loadingAbove = { ...this.loadingAbove, [cid]: true };

            try {
                const answer = await channel.query({ messages: { limit: PAGE, id_lt: oldest } });

                this.hold(channel);

                return (answer?.messages ?? []).length;
            } catch {
                /*
                 * Nothing is written about what exists -- `hold()` is what
                 * copies that out, and it was not reached. A request that
                 * failed is not an answer, and retiring the offer here would
                 * tell somebody they had reached the beginning of a
                 * conversation because their wifi went.
                 */
                return 0;
            } finally {
                this.loadingAbove = { ...this.loadingAbove, [cid]: false };
            }
        },

        raw(cid) {
            return channels.get(cid) ?? null;
        },

        /**
         * May this person write here? Stream says so itself, per channel, in
         * `own_capabilities` — so a role that may read a channel and not post
         * in it gets a note instead of a box that fails on every send. Where
         * Stream says nothing the answer is yes, which is how it always was.
         */
        canSend(cid) {
            const capabilities = channels.get(cid)?.data?.own_capabilities;

            return !Array.isArray(capabilities) || capabilities.includes('send-message');
        },

        /** The same question for reacting, which Stream grants separately. */
        canReact(cid) {
            const capabilities = channels.get(cid)?.data?.own_capabilities;

            return !Array.isArray(capabilities) || capabilities.includes('send-reaction');
        },

        /**
         * Put an emoji on a message, or take yours off again.
         *
         * **Not a message**: nothing is counted unread and nothing makes a
         * sound, because `reaction.new` is not one of the events that do. The
         * list is rebuilt from the channel's own state, the one path every
         * change takes (see `hold()`).
         */
        async react(cid, messageId, type) {
            const channel = this.raw(cid);

            if (!channel || !type) return;

            type = reactionType(type);

            const mine = (this.messages[cid] ?? [])
                .find((message) => message.id === messageId)
                ?.reactions.some((reaction) => reaction.type === type && reaction.mine);

            try {
                if (mine) {
                    await channel.deleteReaction(messageId, type);
                } else {
                    await channel.sendReaction(messageId, { type });
                }
            } catch (error) {
                console.warn('[chat] reaction not saved', error);
            }

            this.hold(channel);
        },

        listen() {
            client.on(async (event) => {
                const cid = event.cid ?? event.channel?.cid;

                if (['notification.message_new', 'notification.added_to_channel'].includes(event.type) && event.channel && !channels.has(event.channel.cid)) {
                    const channel = client.channel(event.channel.type, event.channel.id);
                    await channel.watch({ messages: { limit: PAGE } });
                    this.hold(channel);
                }

                if (cid && channels.has(cid)) {
                    this.hold(channels.get(cid));
                }

                /*
                 * A new message arrives under two names: `message.new` for a
                 * conversation the browser is watching, and
                 * `notification.message_new` for one it is not. Listening for
                 * only the first is listening for only the conversations
                 * already on screen — which are precisely the ones that do not
                 * need a badge.
                 */
                const arrived = ['message.new', 'notification.message_new'].includes(event.type);
                const from = event.message?.user?.id ?? event.user?.id;

                if (arrived && from !== this.me && cid) {
                    /*
                     * A message that lands in a conversation somebody is
                     * looking at has been read. Counting it unread leaves a
                     * badge on the window they are already sitting in, and
                     * nothing they can do clears it — the count is cleared
                     * when a conversation is opened, and this one never was.
                     */
                    if (this.reading(cid)) {
                        this.markRead(cid);
                    } else {
                        this.unreadOf = { ...this.unreadOf, [cid]: (this.unreadOf[cid] ?? 0) + 1 };

                        /*
                         * A badge and a sound, and not a window.
                         *
                         * This used to open the conversation by itself, which
                         * put it in front of somebody mid-sentence in another
                         * record — and, because a drawn conversation reports
                         * itself read, cleared the badge it had just set and
                         * told the sender it had been read. Nobody had read
                         * it. Saying a message is here is the job; deciding
                         * what somebody should be looking at is not.
                         */
                        noise.message();
                    }
                }

                /*
                 * A reply in the thread somebody is reading.
                 *
                 * Stream sends it as an ordinary new message carrying a
                 * parent, and it is deliberately not in the channel's own
                 * messages — so without this the thread only grows when it is
                 * closed and opened again.
                 */
                if (event.type === 'message.new' && event.message?.parent_id && this.thread?.parentId === event.message.parent_id) {
                    const already = this.thread.replies.some((reply) => reply.id === event.message.id);

                    if (!already) {
                        this.thread = { ...this.thread, replies: [...this.thread.replies, messageOf(event.message, this.me)] };
                    }
                }

                /* Read somewhere else: the same person on their phone, or in
                   another window. Their own account reading it is a read. */
                if (['message.read', 'notification.mark_read'].includes(event.type) && cid && event.user?.id === this.me) {
                    this.unreadOf = { ...this.unreadOf, [cid]: 0 };
                }

                /* Somebody else reading or receiving is what moves the ticks
                   under what you sent, so the list is built again from the
                   marks rather than waiting for the next message. */
                if (['message.read', 'message.delivered'].includes(event.type) && cid && event.user?.id !== this.me && channels.has(cid)) {
                    this.hold(channels.get(cid));
                }

                /*
                 * And this end reports the same thing back. A tick that only
                 * ever moves for one of the two people in a conversation is a
                 * tick that is wrong for the other one — delivery is told, not
                 * deduced, and nobody tells it unless we do.
                 */
                if (arrived && from !== this.me && cid && event.message?.id) {
                    this.confirm(cid, event.message.id);
                }

                this.refresh();
            });
        },

        /**
         * Whether this conversation is on screen in front of somebody.
         *
         * On screen is not enough on its own: a conversation open in a tab
         * nobody is looking at has not been read, and marking it read there is
         * how a message gets missed.
         */
        reading(cid) {
            return (this.watching[cid] ?? 0) > 0 && document.visibilityState === 'visible';
        },

        /**
         * Tell Stream this browser has the message.
         *
         * Separate from reading it: arriving on a machine nobody is looking at
         * is still delivery, and saying so is what puts the second tick under
         * it at the other end.
         */
        confirm(cid, messageId) {
            client.markChannelsDelivered?.({
                latest_delivered_messages: [{ cid, id: messageId }],
            }).catch(() => {});
        },

        /** A conversation component saying it is drawing this one, or has stopped. */
        watch(cid, on) {
            const count = (this.watching[cid] ?? 0) + (on ? 1 : -1);

            this.watching = { ...this.watching, [cid]: Math.max(0, count) };
        },

        /** Rebuild what the interface draws from what the client holds. */
        refresh() {
            this.conversations = [...channels.values()]
                .map((channel) => {
                    const conversation = snapshot(channel, this.me);

                    const everyone = this.fullMembers[conversation.cid];
                    if (everyone && conversation.seesMembers) {
                        conversation.people = peopleOf(everyone, this.me, true);
                        conversation.members = Math.max(conversation.members, everyone.length);
                    }

                    conversation.unread = this.unreadOf[conversation.cid] ?? 0;
                    conversation.pinned = this.pinnedOf[conversation.cid] ?? conversation.pinned;

                    return conversation;
                })
                .sort((a, b) => b.at - a.at);

            this.unread = this.conversations.reduce((total, conversation) => total + conversation.unread, 0);
        },

        /**
         * Ask Stream what was unread when we arrived.
         *
         * Once, on connect, and never again while the page is open — because
         * Stream marks a conversation read the moment a message reaches a
         * browser that is watching it, and this browser watches every
         * conversation somebody is in. Asked a second time it answers nought
         * to everything, which is how a badge that had just gone up came
         * straight back down. What happened while the page was shut is the
         * server's to tell us; what happens while it is open, we can see.
         */
        async syncUnread() {
            try {
                const counts = await client.getUnreadCount();
                const map = {};

                (counts.channels ?? []).forEach((channel) => {
                    map[channel.channel_id] = channel.unread_count;
                });

                this.unreadOf = map;
            } catch {
                /* Keep what we have rather than wiping the badges. */
            }
        },

        find(cid) {
            return this.conversations.find((conversation) => conversation.cid === cid) ?? null;
        },

        /* ----------------------------------------------------------- pins */

        /**
         * Pinning, and putting the pin back if Stream refuses.
         *
         * The interface answers immediately because a pin is a small decision
         * nobody should wait for — but an interface that says "pinned" when
         * nothing was pinned is worse than a slow one, so a refusal undoes it.
         */
        async togglePin(cid) {
            const channel = this.raw(cid);

            if (!channel) return;

            const on = !this.find(cid)?.pinned;

            this.pinnedOf = { ...this.pinnedOf, [cid]: on };
            this.refresh();

            try {
                await (on ? channel.pin() : channel.unpin());
            } catch {
                this.pinnedOf = { ...this.pinnedOf, [cid]: !on };
                this.refresh();
            }
        },

        /* -------------------------------------------------------- threads */

        /**
         * Every thread this person is part of.
         *
         * Asked for rather than kept in step: a thread list is something
         * somebody goes to look at, not something that has to be correct while
         * nobody is looking. Stream's `Thread` holds a channel, which holds the
         * client — so, like everything else here, only a flat reading of it
         * crosses into Alpine.
         */
        async loadThreads() {
            try {
                const { threads } = await client.queryThreads({ limit: 25, reply_limit: 1 });

                this.threads = threads
                    .map((thread) => {
                        const state = thread.state.getLatestValue();
                        const parent = state.parentMessage;
                        const last = state.replies[state.replies.length - 1] ?? parent;
                        const cid = state.channel?.cid ?? null;

                        return {
                            id: thread.id,
                            cid,
                            where: state.channel?.data?.name ?? this.find(cid)?.title ?? 'Conversation',
                            channel: state.channel?.type ?? 'messaging',
                            text: parent?.text || (parent?.attachments?.length ? 'Sent a file' : 'A message'),
                            who: parent?.user?.name ?? parent?.user?.id ?? 'Someone',
                            replies: state.replyCount ?? 0,
                            unread: state.read?.[this.me]?.unreadMessageCount ?? 0,
                            people: (state.participants ?? []).length,
                            at: last?.created_at ? new Date(last.created_at).getTime() : 0,
                        };
                    })
                    .filter((thread) => thread.cid !== null)
                    .sort((a, b) => b.at - a.at);
            } catch {
                /* Say none rather than leaving a spinner: a thread list that
                   cannot be fetched is a thread list nobody can act on. */
                this.threads = [];
            }

            this.threadsReady = true;
        },

        /**
         * Opening a thread: the message that started it and every reply.
         *
         * The parent usually comes from the window we already hold, which is
         * why a thread opens with no round trip when it is opened from the
         * conversation it is in. From the Threads tab the parent may be older
         * than that window, so it is fetched.
         */
        async openThread(cid, parentId) {
            this.thread = { cid, parentId, title: this.find(cid)?.title ?? '', loading: true, failed: false, parent: null, replies: [] };

            try {
                const channel = this.raw(cid);
                const held = (this.messages[cid] ?? []).find((message) => message.id === parentId);
                const [answer, parent] = await Promise.all([
                    channel.getReplies(parentId, { limit: 50 }),
                    held ? Promise.resolve(held) : client.getMessage(parentId).then((got) => messageOf(got.message, this.me)),
                ]);

                this.thread = {
                    cid,
                    parentId,
                    title: this.find(cid)?.title ?? '',
                    loading: false,
                    failed: false,
                    parent,
                    replies: (answer.messages ?? [])
                        .filter((message) => message.type !== 'deleted')
                        .map((message) => messageOf(message, this.me)),
                };
            } catch {
                this.thread = { ...this.thread, loading: false, failed: true };
            }
        },

        closeThread() {
            this.thread = null;
        },

        /**
         * A reply that stays in its thread.
         *
         * `show_in_channel: false` is the whole point of a thread: a side
         * conversation about one message does not push the room's own
         * conversation up the screen.
         */
        async reply(cid, parentId, text) {
            const sent = await this.raw(cid)?.sendMessage({ text, parent_id: parentId, show_in_channel: false });

            if (this.thread?.parentId === parentId && sent?.message) {
                this.thread = { ...this.thread, replies: [...this.thread.replies, messageOf(sent.message, this.me)] };
            }
        },

        initials: initialsOf,

        /** The line under a conversation's name. */
        subtitle(conversation) {
            if (!conversation) return '';

            if (conversation.type === 'team') {
                return `${conversation.members} ${conversation.members === 1 ? 'member' : 'members'}`;
            }

            /* Not their address: a directory of colleagues does not need to
               publish everybody's email on every row to say who they are. */
            return conversation.online ? 'Online' : 'Offline';
        },

        /* ------------------------------------------------------- the dock */

        restoreOpen() {
            try {
                const saved = JSON.parse(sessionStorage.getItem(OPEN_KEY) ?? '[]');
                this.open = saved.filter((cid) => channels.has(cid)).slice(0, DOCK_LIMIT);
            } catch {
                this.open = [];
            }
        },

        rememberOpen() {
            try {
                sessionStorage.setItem(OPEN_KEY, JSON.stringify(this.open));
            } catch {
                /* A private window: boxes simply do not survive the page. */
            }
        },

        openBox(cid) {
            if (!this.open.includes(cid)) {
                this.open = [cid, ...this.open].slice(0, DOCK_LIMIT);
            }

            this.rememberOpen();
            this.markRead(cid);
        },

        closeBox(cid) {
            this.open = this.open.filter((open) => open !== cid);
            this.rememberOpen();
        },

        /**
         * Reading a conversation.
         *
         * Only while the tab is in front of somebody: a conversation open in a
         * window nobody is looking at has not been read, and marking it read
         * there is how a message gets missed.
         */
        async markRead(cid) {
            const channel = this.raw(cid);

            if (!channel || document.visibilityState !== 'visible') {
                return;
            }

            this.unreadOf = { ...this.unreadOf, [cid]: 0 };
            this.refresh();

            await channel.markRead().catch(() => {});
        },

        /* ---------------------------------------------------- starting one */

        /**
         * A direct message, which is the same conversation however many times
         * it is started: `distinct` means Stream hands back the one that
         * already exists rather than making a second.
         */
        async messagePerson(userId) {
            /*
             * Opened by the server, not here. A browser that can make a channel
             * can make one with anybody whose id it can work out — and an id is
             * a hash of an email address, not a secret. The server knows who
             * this person may write to; this does not.
             */
            const made = await ask(ENDPOINTS.direct, { method: 'POST', body: JSON.stringify({ user: userId }) });
            const channel = client.channel(made.type, made.id);
            await channel.watch({ messages: { limit: PAGE } });

            this.hold(channel);
            this.refresh();
            this.openBox(channel.cid);

            return channel.cid;
        },

        async createChannel(payload) {
            const made = await ask(ENDPOINTS.channels, { method: 'POST', body: JSON.stringify(payload) });
            const channel = client.channel(made.type, made.id);

            await channel.watch({ messages: { limit: PAGE } });

            this.hold(channel);
            this.refresh();

            return channel.cid;
        },

        async addMembers(cid, add) {
            const channel = this.raw(cid);

            await ask(ENDPOINTS.members, {
                method: 'POST',
                body: JSON.stringify({ type: channel.type, id: channel.id, add }),
            });

            await channel.watch({ messages: { limit: PAGE } });
            this.hold(channel);
            this.refresh();
            if (this.fullMembers[cid]) await this.loadAllMembers(cid);
        },

        /**
         * **Everybody in a channel, past the hundred Stream sends with it**,
         * a hundred at a time — for the details list of a big group.
         */
        async loadAllMembers(cid) {
            const channel = this.raw(cid);
            if (!channel?.queryMembers) return;

            const users = [];

            for (let offset = 0; offset < 2000; offset += 100) {
                const page = await channel.queryMembers({}, { created_at: 1 }, { limit: 100, offset });
                const found = (page?.members ?? []).map((member) => member.user).filter(Boolean);

                users.push(...found);
                if (found.length < 100) break;
            }

            this.fullMembers = { ...this.fullMembers, [cid]: users };
            this.refresh();
        },

        /** Everybody out and the channel deleted, on the server's say-so. */
        async destroyChannel(cid) {
            const channel = this.raw(cid);

            await tell(ENDPOINTS.destroy, { type: channel.type, id: channel.id });

            channels.delete(cid);
            this.closeBox(cid);
            if (this.active === cid) this.active = null;
            this.refresh();
        },

        async removeMember(cid, id) {
            const channel = this.raw(cid);

            await tell(ENDPOINTS.members, { type: channel.type, id: channel.id, remove: [id] });

            await channel.watch({ messages: { limit: PAGE } });
            this.hold(channel);
            this.refresh();
            if (this.fullMembers[cid]) await this.loadAllMembers(cid);
        },

        async directory(search = '') {
            const query = search ? `?q=${encodeURIComponent(search)}` : '';

            return ask(`${ENDPOINTS.directory}${query}`);
        },

        /**
         * One colleague, in more detail than a directory row.
         *
         * Asked of the portal rather than of Stream: whether somebody is at
         * their desk, what hours they are working today and whether they are
         * on leave are not things a chat service knows, and only the portal
         * those people work in can answer them.
         */
        async personCard(userId) {
            return ask(`${ENDPOINTS.person}?user=${encodeURIComponent(userId)}`);
        },

        /* ------------------------------------------------------- messaging */

        async send(cid, text) {
            await this.raw(cid)?.sendMessage({ text });
        },

        typing(cid) {
            this.raw(cid)?.keystroke().catch(() => {});
        },

        async remove(cid, messageId) {
            await client.deleteMessage(messageId);
        },

        async upload(cid, file) {
            const channel = this.raw(cid);
            const image = file.type.startsWith('image/');
            const uploaded = image ? await channel.sendImage(file) : await channel.sendFile(file);

            await channel.sendMessage({
                text: '',
                attachments: [
                    image
                        ? { type: 'image', image_url: uploaded.file, fallback: file.name }
                        : { type: 'file', asset_url: uploaded.file, title: file.name, file_size: file.size, mime_type: file.type },
                ],
            });
        },
    });

    /**
     * One conversation: the messages and the composer. The page's room and the
     * dock's floating box both use it, so a message cannot start looking
     * different depending on where it is read.
     */
    Alpine.data('chatConversation', (resolve) => ({
        text: '',
        sending: false,
        uploading: false,
        /** Whether something is being dragged over the conversation. */
        over: false,
        depth: 0,
        error: null,
        typing: [],

        get cid() {
            return typeof resolve === 'function' ? resolve() : resolve;
        },

        get messages() {
            return this.$store.chat.messages[this.cid] ?? [];
        },

        /** What is above the top of the list, and whether it is on its way. */
        get older() {
            return {
                more: !! this.$store.chat.moreAbove[this.cid],
                loading: !! this.$store.chat.loadingAbove[this.cid],
            };
        },

        init() {
            /* Say we are drawing it, so a message arriving in front of
               somebody is not counted as unread. */
            this.$store.chat.watch(this.cid, true);
            this.$store.chat.markRead(this.cid);
            this.scroll();

            /* Coming back to the tab is reading what is in front of them. */
            this.onVisible = () => {
                if (document.visibilityState === 'visible') this.$store.chat.markRead(this.cid);
            };

            document.addEventListener('visibilitychange', this.onVisible);

            /* Somebody typing is worth showing and not worth storing. */
            const channel = this.$store.chat.raw(this.cid);

            channel?.on((event) => {
                if (event.type === 'typing.start' && event.user?.id !== this.$store.chat.me) {
                    this.typing = [...new Set([...this.typing, event.user.name || event.user.id])];
                }

                if (event.type === 'typing.stop') {
                    this.typing = this.typing.filter((name) => name !== (event.user?.name || event.user?.id));
                }

                if (event.type === 'message.new') {
                    this.scroll();
                }
            });
        },

        destroy() {
            this.$store.chat.watch(this.cid, false);
            document.removeEventListener('visibilitychange', this.onVisible);
        },

        /**
         * Reaching the top of the list is the request for what is above it.
         *
         * Declared on the list in the markup rather than attached here -- see
         * the note there. A little short of the top, so the page is being
         * fetched while somebody is still moving towards it rather than after
         * they have stopped and found nothing.
         */
        nearTop(list) {
            if (list.scrollTop < 160) this.more();
        },

        /**
         * Fetching the page above without moving what somebody is reading.
         *
         * Messages go in at the top, and a list that has grown taller while
         * `scrollTop` stayed the same is a list showing a different part of
         * itself: the line being read jumps away and has to be found again.
         *
         * So a row is held rather than a distance, and the second row rather
         * than the first. Measuring from the bottom, or from the top row, is
         * nearly right and visibly wrong at exactly the place somebody is
         * looking: the top message in a list always has the date drawn above
         * it, and once a page goes in above it that date belongs to another
         * message and is taken off this one. That row is the only one whose
         * own shape changes -- everything below it is untouched -- so the row
         * after it is the nearest thing to where somebody is reading that is
         * guaranteed not to move. It is found again afterwards and the
         * difference is scrolled away.
         */
        async more() {
            const list = this.$refs.list;

            if (! list) return;

            const rows = list.querySelectorAll('[data-mid]');
            const anchor = rows[1] ?? rows[0] ?? null;
            const mid = anchor?.dataset.mid ?? null;
            const was = anchor?.offsetTop ?? 0;
            const from = list.scrollTop;

            if (await this.$store.chat.earlier(this.cid) === 0) return;

            this.$nextTick(() => {
                const same = mid === null ? null : list.querySelector(`[data-mid="${mid}"]`);

                if (same !== null) {
                    list.scrollTop = from + (same.offsetTop - was);
                }
            });
        },

        async send() {
            const text = this.text.trim();

            if (text === '' || this.sending) return;

            this.sending = true;
            this.text = '';

            const field = this.$refs.field;

            if (field) field.style.height = 'auto';

            try {
                await this.$store.chat.send(this.cid, text);

                /* Answering is reading. Leaving a badge on a conversation
                   somebody just replied in is telling them about their own
                   message. */
                this.$store.chat.markRead(this.cid);
                this.scroll();
            } catch (error) {
                this.error = 'That message did not send.';
                this.text = text;
            } finally {
                this.sending = false;
            }
        },

        typingStarted() {
            this.$store.chat.typing(this.cid);
        },

        /*
         * Files arrive three ways -- the paperclip, a drop onto the
         * conversation, and a paste -- and all three end up in `hold`. The
         * picker is the only one the browser filters for us, so what its
         * `accept` does for free has to be done by hand for the other two.
         */
        async attach(event) {
            await this.hold(event.target.files);

            /* Cleared, or choosing the same file twice in a row is silence:
               the input's value has not changed, so neither has `change`. */
            event.target.value = '';
        },

        /** Whatever is on the clipboard, which here is usually a screenshot. */
        pasted(event) {
            const files = [...(event.clipboardData?.items ?? [])]
                .filter((item) => item.kind === 'file')
                .map((item) => item.getAsFile())
                .filter(Boolean);

            /* Pasted words are the browser's business, not ours. */
            if (files.length === 0) return;

            event.preventDefault();
            this.hold(files);
        },

        dropped(event) {
            this.depth = 0;
            this.over = false;
            this.hold(event.dataTransfer?.files);
        },

        /*
         * Dragging across the conversation crosses every message in it, and
         * each crossing is a `dragleave` -- a sheet drawn from those events
         * alone blinks the whole way down. Counting what has been entered and
         * not yet left is the usual answer to it.
         */
        entered(event) {
            if (! [...(event.dataTransfer?.types ?? [])].includes('Files')) return;

            this.depth++;
            this.over = true;
        },

        left() {
            this.depth = Math.max(0, this.depth - 1);

            if (this.depth === 0) this.over = false;
        },

        /**
         * Send them, one at a time and in the order they were given.
         *
         * One refused file does not hold up the rest: somebody who drags four
         * screenshots in and has the third turn out to be a .heic wanted the
         * other three sent, not the lot returned.
         */
        async hold(list) {
            const files = [...(list ?? [])];

            if (files.length === 0 || this.uploading) return;

            const allowed = (this.$el.dataset.types ?? '').split(',').filter(Boolean);
            const limit = Number(this.$el.dataset.maxMb ?? 25);
            const refused = [];

            this.uploading = true;
            this.error = null;

            for (const given of files) {
                const file = this.named(given);

                if (allowed.length > 0 && ! allowed.includes(file.type)) {
                    refused.push(`${file.name} is not a kind of file chat takes.`);

                    continue;
                }

                if (file.size > limit * 1024 * 1024) {
                    refused.push(`${file.name} is larger than ${limit} MB.`);

                    continue;
                }

                try {
                    await this.$store.chat.upload(this.cid, file);
                    this.scroll();
                } catch {
                    refused.push(`${file.name} did not upload.`);
                }
            }

            this.uploading = false;

            /* The first refusal in full and a count for the rest: four lines
               of error over a composer leave nowhere to type. */
            this.error = refused.length === 0
                ? null
                : refused[0] + (refused.length === 1 ? '' : refused.length === 2
                    ? ' One other did not go either.'
                    : ` ${refused.length - 1} others did not go either.`);
        },

        /*
         * A screenshot off the clipboard is called `image.png` -- by
         * everybody, every time -- and a conversation of those is a
         * conversation of files nobody can tell apart. The minute it was
         * pasted is the one thing that does tell them apart.
         */
        named(file) {
            if (file.name && file.name !== 'image.png') return file;

            /* A colon is not a filename on two of the three platforms this
               will be saved on. */
            const at = new Date()
                .toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
                .replace(/:/g, '.');
            const kind = (file.type.split('/')[1] ?? 'png').replace('jpeg', 'jpg');

            return new File([file], `Screenshot ${at}.${kind}`, { type: file.type });
        },

        remove(message) {
            if (message.mine) this.$store.chat.remove(this.cid, message.id);
        },

        /** The few offered on hover, before the full picker. */
        quick: ['👍', '✅', '❤️', '😂'],

        react(message, type) {
            this.$store.chat.react(this.cid, message.id, type);
        },

        /** Every emoji there is, from a button on the message. */
        pick(event, message) {
            pickEmoji(event.currentTarget, (emoji) => this.react(message, emoji));
        },

        /** The message, with any address in it pressable. See `linkify`. */
        linked(text) {
            return linkify(text);
        },

        /** A picture opens here, not in a tab somebody has to come back from. */
        look(file, message) {
            this.$store.chat.view(file, { ...message, cid: this.cid });
        },

        at(message) {
            return new Date(message.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        },

        /**
         * Whether this message starts a new run.
         *
         * A run is one person talking without interruption for a few minutes,
         * and it gets one avatar and one name. Repeating them on every line
         * says the same thing over and over and turns a conversation into a log.
         */
        startsRun(index) {
            const message = this.messages[index];
            const before = this.messages[index - 1];

            if (!before || before.userId !== message.userId) return true;
            if (this.opensDay(index)) return true;

            return message.at - before.at > 5 * 60 * 1000;
        },

        opensDay(index) {
            const day = (message) => new Date(message.at).toDateString();

            return index === 0 || day(this.messages[index]) !== day(this.messages[index - 1]);
        },

        dayOf(message) {
            const at = new Date(message.at);

            if (at.toDateString() === new Date().toDateString()) return 'Today';
            if (at.toDateString() === new Date(Date.now() - 86400000).toDateString()) return 'Yesterday';

            return at.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
        },

        grow(field) {
            field.style.height = 'auto';
            field.style.height = `${Math.min(field.scrollHeight, 160)}px`;
        },

        scroll() {
            this.$nextTick(() => {
                const list = this.$refs.list;

                if (list) list.scrollTop = list.scrollHeight;
            });
        },
    }));

    /**
     * The bar along the bottom of every page, and the panel above it.
     *
     * Chat is a bar and not a page, because the point of it is answering
     * somebody while doing something else: a page means leaving what you were
     * doing and then finding your way back to it. The five tabs are five
     * questions somebody actually has -- what did I keep, who is talking to
     * me, which rooms am I in, what am I replying to, who else is here -- and
     * each answers in the same column, so nothing moves under the cursor.
     *
     * Expanded, the same panel fills the window and shows the full chat, which
     * is why there is no separate chat page that could be out of step with it.
     */
    /**
     * One conversation window, and who it is with.
     *
     * The name at the top of a conversation was a label: the only thing it did
     * was fold the window, which is also what the rest of the header does. It
     * is the one place somebody is already looking when they wonder whether the
     * person they are writing to is even at work today — so pressing it says.
     */
    Alpine.data('chatBox', () => ({
        folded: false,

        /** Whose card is showing, what it holds, and how it went. */
        whoFor: null,
        who: null,
        whoOurs: false,
        whoLoading: false,
        whoFailed: false,

        /**
         * The one other person here, or null.
         *
         * A group has no "them" — a card over a channel of nine would have to
         * pick one of them, and whichever it picked would be the wrong one.
         */
        otherIn(conversation) {
            if (! conversation || conversation.type === 'team') return null;

            const ids = conversation.memberIds ?? [];

            return ids.length === 1 ? ids[0] : null;
        },

        async showWho(userId) {
            if (! userId) return;

            /* Pressing the name again puts it away: one press out, one back,
               which is what the tabs in the bar already do. */
            if (this.whoFor === userId) return this.closeWho();

            this.whoFor = userId;
            this.who = null;
            this.whoOurs = false;
            this.whoFailed = false;
            this.whoLoading = true;

            try {
                const answer = await this.$store.chat.personCard(userId);

                /* The window was closed, or another name pressed, while this
                   was in the air. */
                if (this.whoFor !== userId) return;

                this.who = answer.card ?? null;
                this.whoOurs = !! answer.ours;
            } catch {
                if (this.whoFor !== userId) return;

                this.whoFailed = true;
            } finally {
                if (this.whoFor === userId) this.whoLoading = false;
            }
        },

        closeWho() {
            this.whoFor = null;
            this.who = null;
            this.whoOurs = false;
            this.whoFailed = false;
            this.whoLoading = false;
        },
    }));

    Alpine.data('chatBar', () => ({
        /** Which tab is open. Null is the bar on its own. */
        tab: null,

        /** Filling the window: the whole chat rather than a column. */
        wide: false,

        search: '',
        order: 'recent',
        unreadOnly: false,
        ordering: false,

        /** The directory, once somebody asks for it. */
        people: null,
        peopleFailed: false,
        searching: null,

        init() {
            /* Connecting is a websocket and a vendor handshake, and nobody
               opened the portal to look at the chat bar. It happens once the
               page they did ask for has drawn. */
            whenIdle(() => this.$store.chat.connect());

            /* Somewhere else asking for chat. */
            window.addEventListener('chat:open', (event) => {
                this.$store.chat.connect();
                this.wide = !! event.detail?.wide;
                this.tab = event.detail?.tab ?? this.tab ?? 'chats';
                this.load();
            });

            window.addEventListener('chat:close', () => this.close());

            /*
             * Full screen means full screen: the page underneath stops
             * scrolling, so a wheel over the chat does not move a list nobody
             * can see behind it.
             */
            this.$watch('wide', (value) => document.body.classList.toggle('rc-locked', value));

            /* Escape closes what is in front of somebody, innermost first. */
            window.addEventListener('keydown', (event) => {
                /* The picture is in front of all of it, so escape belongs to
                   it and stops there. Without this, one press shuts the
                   photograph and the panel behind it, and somebody who wanted
                   to stop looking at an image has lost their place in the
                   conversation. Closed here as well as by the dialog, for the
                   browser where it is not a modal one. */
                if (this.$store.chat.viewing) {
                    if (event.key === 'Escape') this.$store.chat.unview();

                    return;
                }

                if (event.key !== 'Escape' || this.tab === null) return;

                if (this.$store.chat.thread) return this.$store.chat.closeThread();
                if (this.wide) return (this.wide = false);

                this.close();
            });
        },

        /* ------------------------------------------------------- the tabs */

        show(tab) {
            this.$store.chat.connect();

            /* Pressing the tab that is already open closes the panel, which is
               what a bar is for: one press out, one press back. */
            if (this.tab === tab && ! this.wide) {
                return this.close();
            }

            this.tab = tab;
            this.search = '';
            this.$store.chat.closeThread();
            this.load();
        },

        close() {
            this.tab = null;
            this.wide = false;
            this.$store.chat.closeThread();
        },

        /** What a tab needs that is not already here. */
        load() {
            if (this.tab === 'threads') this.$store.chat.loadThreads();
            if (this.tab === 'people' && this.people === null) this.loadPeople();
        },

        async loadPeople() {
            this.peopleFailed = false;

            try {
                const answer = await this.$store.chat.directory(this.search.trim());

                this.people = Object.entries(answer.groups ?? {}).map(([key, group]) => ({
                    key,
                    label: group.label,
                    people: group.people ?? [],
                }));
            } catch {
                this.people = [];
                this.peopleFailed = true;
            }
        },

        /**
         * Searching the directory, which is Stream's and not this browser's,
         * so it is one request behind the typing rather than one per keystroke.
         */
        searchPeople() {
            clearTimeout(this.searching);
            this.searching = setTimeout(() => this.loadPeople(), 250);
        },

        /* ------------------------------------------------------ the lists */

        get rows() {
            const term = this.search.trim().toLowerCase();

            let rows = this.$store.chat.conversations;

            if (this.tab === 'pins') rows = rows.filter((row) => row.pinned);
            if (this.tab === 'chats') rows = rows.filter((row) => row.type !== 'team');
            if (this.tab === 'channels') rows = rows.filter((row) => row.type === 'team');

            if (this.unreadOnly) rows = rows.filter((row) => row.unread > 0);
            if (term !== '') rows = rows.filter((row) => row.title.toLowerCase().includes(term));

            return this.order === 'active' ? [...rows].sort((a, b) => b.activity - a.activity) : rows;
        },

        get threads() {
            const term = this.search.trim().toLowerCase();
            const rows = this.$store.chat.threads;

            if (term === '') return rows;

            return rows.filter((row) => `${row.text} ${row.where} ${row.who}`.toLowerCase().includes(term));
        },

        /** The directory, minus anybody the filters have ruled out. */
        get groups() {
            const rows = (this.people ?? []).map((group) => ({
                ...group,
                people: this.unreadOnly ? group.people.filter((person) => person.online) : group.people,
            }));

            return rows.filter((group) => group.people.length > 0);
        },

        /** The label on the order button says what it sorted by. */
        get orderLabel() {
            return this.order === 'active' ? 'Most active' : 'Recent';
        },

        /* ------------------------------------------------- opening things */

        /**
         * A conversation opens in its own window, beside the panel.
         *
         * Never inside it: the panel is the summary -- the lists, the pins, the
         * people -- and a conversation read in the same column replaces the
         * thing somebody was using to find the next one. Two windows is also
         * two conversations at once, which is the point of a dock.
         */
        open(cid) {
            this.$store.chat.openBox(cid);

            /* Expanded, the full chat is already showing it; shrink back so
               the window that just opened is not behind the panel. */
            this.wide = false;
        },

        back() {
            this.$store.chat.closeThread();
        },

        async message(userId) {
            const cid = await this.$store.chat.messagePerson(userId);

            this.tab = 'chats';
            this.open(cid);
        },

        get boxes() {
            return this.$store.chat.open.filter((cid) => this.$store.chat.find(cid));
        },

        get heading() {
            return this.$store.chat.thread ? 'Thread' : 'Chat';
        },

        get subheading() {
            return this.$store.chat.thread ? `in ${this.$store.chat.thread.title}` : this.status.label;
        },

        /**
         * The number on a tab.
         *
         * Unread, never a total: a tab that says "12" when twelve channels
         * exist and nothing has happened in any of them is a badge nobody can
         * ever clear, so people stop reading badges.
         */
        countFor(tab) {
            const unread = (rows) => rows.reduce((total, row) => total + row.unread, 0);
            const rows = this.$store.chat.conversations;

            if (tab === 'pins') return unread(rows.filter((row) => row.pinned));
            if (tab === 'chats') return unread(rows.filter((row) => row.type !== 'team'));
            if (tab === 'channels') return unread(rows.filter((row) => row.type === 'team'));
            if (tab === 'threads') return unread(this.$store.chat.threads);

            return 0;
        },

        /** Where the bar stands: connected, trying, or not available here. */
        get status() {
            if (this.$store.chat.failed) return { label: 'Unavailable', tone: 'off' };
            if (! this.$store.chat.ready) return { label: 'Connecting', tone: 'wait' };

            return { label: 'Available', tone: 'on' };
        },
    }));

    /**
     * A thread: the message that started it, its replies, and a box to add one.
     *
     * Separate from `chatConversation` because a thread is not a conversation.
     * It has no unread count of its own to clear, no typing indicator worth the
     * traffic, and its replies deliberately never appear in the room -- which
     * is the only reason to start one instead of just answering.
     */
    Alpine.data('chatThread', () => ({
        text: '',
        sending: false,
        error: null,

        get thread() {
            return this.$store.chat.thread;
        },

        async send() {
            const text = this.text.trim();
            const thread = this.thread;

            if (text === '' || this.sending || ! thread) return;

            this.sending = true;
            this.text = '';
            this.error = null;

            try {
                await this.$store.chat.reply(thread.cid, thread.parentId, text);
                this.scroll();
            } catch {
                this.error = 'That reply did not send.';
                this.text = text;
            } finally {
                this.sending = false;
            }
        },

        scroll() {
            this.$nextTick(() => {
                const list = this.$refs.replies;

                if (list) list.scrollTop = list.scrollHeight;
            });
        },

        at(message) {
            return new Date(message.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        },
    }));

    /** The page: every conversation, and what it takes to manage them. */
    Alpine.data('chatPage', () => ({
        search: '',
        unreadOnly: false,
        picking: false,
        /** The side panel that says who is in the conversation. */
        details: false,
        /** Folded sections of the rail, as every chat application has. */
        folded: { channels: false, direct: false },
        people: {},
        chosen: [],
        /** Every person the picker has seen, by id, so the chosen tray can
            still name somebody a later search no longer lists. */
        seen: {},
        pasted: '',
        pasteOpen: false,
        pasteNote: null,
        form: { name: '', type: 'team' },
        error: null,
        loading: false,

        init() {
            this.$store.chat.connect();

            /* A big group's details list: Stream sent only the first hundred. */
            this.$watch('details', (on) => {
                const current = this.current;

                if (on && current?.seesMembers && current.members > 100) {
                    this.$store.chat.loadAllMembers(current.cid).catch(() => {});
                }
            });

        },

        get conversations() {
            const term = this.search.trim().toLowerCase();

            return this.$store.chat.conversations.filter((conversation) => {
                if (this.unreadOnly && conversation.unread === 0) return false;

                return term === '' || conversation.title.toLowerCase().includes(term);
            });
        },

        get channels() {
            return this.conversations.filter((conversation) => conversation.type === 'team');
        },

        get direct() {
            return this.conversations.filter((conversation) => conversation.type !== 'team');
        },

        get current() {
            return this.$store.chat.find(this.$store.chat.active);
        },

        open(cid) {
            this.$store.chat.active = cid;
            this.$store.chat.markRead(cid);
        },

        /* --------------------------------------------- starting something */

        async pick(mode = 'person') {
            this.picking = mode;
            this.error = null;
            this.chosen = [];
            this.pasted = '';
            this.pasteOpen = false;
            this.pasteNote = null;
            this.form = { name: '', type: mode === 'channel' ? 'team' : 'messaging' };

            if (Object.keys(this.people).length === 0) await this.loadPeople();
        },

        async loadPeople(search = '') {
            this.loading = true;

            try {
                const answer = await this.$store.chat.directory(search);
                this.people = answer.groups ?? {};

                for (const group of Object.values(this.people)) {
                    for (const person of group.people ?? []) this.seen[person.id] = person;
                }
            } finally {
                this.loading = false;
            }
        },

        toggle(id) {
            if (this.already(id)) return;

            this.chosen = this.chosen.includes(id)
                ? this.chosen.filter((chosen) => chosen !== id)
                : [...this.chosen, id];
        },

        /* ------------------------------------------ building a group fast
           (`chat.group_tools`, Langford 24 Dec 2026) */

        get groupTools() {
            return !!this.$store.chat.abilities['group-tools'] && this.picking !== 'person';
        },

        /** Everybody the picker is showing now, once each. */
        get shown() {
            return Object.values(this.people).flatMap((group) => group.people ?? []);
        },

        /**
         * **Whole teams in one press**: every department and role among the
         * people shown — a client's trainees, a position, a job title — with
         * how many are still to add. Largest first, a dozen at most.
         */
        get quickSets() {
            const sets = new Map();

            for (const person of this.shown) {
                for (const label of [person.department, person.title]) {
                    if (!label || label === 'Candidate') continue;
                    if (!sets.has(label)) sets.set(label, []);
                    sets.get(label).push(person.id);
                }
            }

            return [...sets.entries()]
                .map(([label, ids]) => ({
                    label,
                    ids,
                    left: ids.filter((id) => !this.chosen.includes(id) && !this.already(id)).length,
                }))
                .filter((set) => set.ids.length > 1)
                .sort((a, b) => b.ids.length - a.ids.length || a.label.localeCompare(b.label))
                .slice(0, 12);
        },

        addAll(ids) {
            const add = ids.filter((id) => !this.chosen.includes(id) && !this.already(id));
            this.chosen = [...this.chosen, ...add];
        },

        /** Everybody the search found, in one press. */
        get shownLeft() {
            return this.shown.filter((person) => !this.chosen.includes(person.id) && !this.already(person.id)).length;
        },

        selectAllShown() {
            this.addAll(this.shown.map((person) => person.id));
        },

        /**
         * **A pasted list of addresses**, from a spreadsheet or an email:
         * every one that is somebody here is chosen, and the ones that are
         * not are named rather than dropped without a word.
         */
        addPasted() {
            const byEmail = {};
            for (const person of Object.values(this.seen)) {
                if (person.email) byEmail[person.email.toLowerCase()] = person.id;
            }

            const asked = [...new Set(this.pasted.toLowerCase().match(/[^\s,;<>"'()]+@[^\s,;<>"'()]+/g) ?? [])];
            const found = asked.filter((email) => byEmail[email]);
            const missing = asked.filter((email) => !byEmail[email]);

            this.addAll(found.map((email) => byEmail[email]));
            this.pasteNote = asked.length === 0
                ? 'No email addresses in that.'
                : `${found.length} of ${asked.length} added.` + (missing.length ? ` Not found: ${missing.join(', ')}` : '');
            if (missing.length === 0 && found.length) this.pasted = '';
        },

        /** Who is chosen, by name, so a mistake can be taken back. */
        get chosenPeople() {
            return this.chosen.map((id) => this.seen[id] ?? { id, name: id });
        },

        /**
         * **Destroy**: the channel deleted, for everybody in it. Confirmed in
         * the chat's own dialog by typing its name, because it cannot be
         * taken back from here.
         */
        destroying: null,
        destroyTyped: '',
        destroyError: null,
        destroyBusy: false,

        askDestroy() {
            const current = this.current;
            if (!current) return;

            this.destroying = { cid: current.cid, title: String(current.title), members: current.members };
            this.destroyTyped = '';
            this.destroyError = null;
        },

        get destroyMatches() {
            return !!this.destroying && this.destroyTyped.trim() === this.destroying.title.trim();
        },

        async destroyConfirmed() {
            if (!this.destroyMatches || this.destroyBusy) return;

            this.destroyBusy = true;
            this.destroyError = null;

            try {
                await this.$store.chat.destroyChannel(this.destroying.cid);
                this.destroying = null;
                this.details = false;
            } catch (error) {
                this.destroyError = error.message || 'It could not be destroyed.';
            } finally {
                this.destroyBusy = false;
            }
        },

        /** Already in the conversation being added to — offering them again
            is offering something that does nothing. */
        already(id) {
            return this.picking === 'members'
                && !!this.current?.people.some((person) => person.id === id);
        },

        async messagePerson(id) {
            const cid = await this.$store.chat.messagePerson(id);

            this.picking = false;
            this.open(cid);
        },

        async create() {
            this.error = null;

            if (this.form.name.trim() === '') {
                this.error = 'Give it a name first.';

                return;
            }

            try {
                const cid = await this.$store.chat.createChannel({ ...this.form, members: this.chosen });

                this.picking = false;
                this.open(cid);
            } catch (error) {
                this.error = 'That could not be created.';
            }
        },

        /** Adding people to the conversation already open. */
        /** Taking somebody out of the open channel, after asking. */
        /** Taking somebody out, asked in the chat's own dialog. */
        removing: null,
        removeError: null,
        removeBusy: false,

        removePerson(person) {
            this.removing = person;
            this.removeError = null;
        },

        async removeConfirmed() {
            if (!this.removing || this.removeBusy) return;

            this.removeBusy = true;
            this.removeError = null;

            try {
                await this.$store.chat.removeMember(this.$store.chat.active, this.removing.id);
                this.removing = null;
            } catch (error) {
                this.removeError = error.message;
            } finally {
                this.removeBusy = false;
            }
        },

        async addChosen() {
            if (this.chosen.length === 0) return;

            try {
                await this.$store.chat.addMembers(this.$store.chat.active, this.chosen);
                this.picking = false;
            } catch (error) {
                this.error = 'Those people could not be added.';
            }
        },
    }));
}
