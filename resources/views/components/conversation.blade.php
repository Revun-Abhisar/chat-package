@props(['for' => '$store.chat.active'])
@php
    /*
     * Somebody the portal has limited to direct messages gets no threads: no
     * way to start one, and no count to open one by. A portal that limits
     * nobody is unchanged (Contracts\RestrictsChat).
     */
    $chatDirectory = app(\Revun\Chat\Contracts\ParticipantDirectory::class);
    $chatPerson = $chatDirectory->current();
    $threads = ! ($chatPerson !== null
        && $chatDirectory instanceof \Revun\Chat\Contracts\RestrictsChat
        && $chatDirectory->onlyDirectMessages($chatPerson));
@endphp

{{--
    One conversation, wherever it is read: the page's room and the dock's
    floating box render this, so a message cannot start looking different
    depending on where somebody saw it.

    `for` is an Alpine expression, not a value — inside an x-for it is the loop
    variable. Quoting it would pass the word rather than the conversation.
--}}
<div
    x-data="chatConversation(() => ({{ $for }}))"
    data-max-mb="{{ config('chat.files.max_megabytes', 25) }}"
    {{-- The same list the picker's `accept` is built from. A file dropped or
         pasted is never offered that list, so the composer has to hold it. --}}
    data-types="{{ implode(',', (array) config('chat.files.types', [])) }}"
    class="rc-talk"
    @paste="pasted($event)"
    @dragenter.prevent="entered($event)"
    @dragover.prevent
    @dragleave="left()"
    @drop.prevent="dropped($event)"
>
    {{-- A dropped file lands anywhere on the conversation rather than on a
         strip beside the paperclip: somebody dragging a screenshot in is
         aiming at the conversation, which is the part of this they can see. --}}
    <template x-if="over">
        <div class="rc-drop" aria-hidden="true">
            <span class="rc-drop__sheet">
                <x-chat::icon name="paperclip" />
                {{ __('Drop to send') }}
            </span>
        </div>
    </template>

    {{-- The scroll handler is declared here rather than attached in `init()`.
         It was attached there, against `$refs.list`, and `$refs` is filled
         while Alpine walks the children -- which happens after `x-data`'s own
         `init()` runs. A `$nextTick` is usually long enough and is not a
         promise, and when it is not long enough the attach returns quietly and
         the conversation simply never loads its history. Declared on the
         element there is no moment to be early for. --}}
    <div class="rc-messages" x-ref="list" @scroll.passive="nearTop($event.target)">
        {{-- What is above the first message, said rather than left to be
             discovered.

             Scrolling to the top fetches it on its own, and this strip is
             still worth the room: a conversation short enough to fit does not
             scroll at all, so there would be no way to ask for its history;
             a fetch in flight is otherwise a pause with nothing to explain
             it; and the beginning of a conversation reads exactly like a
             conversation that has stopped loading. --}}
        <template x-if="messages.length > 0">
            <div class="rc-earlier">
                <template x-if="older.loading">
                    <span class="rc-earlier__wait">{{ __('Loading earlier messages…') }}</span>
                </template>

                <template x-if="! older.loading && older.more">
                    <button type="button" class="rc-earlier__more" @click="more()">
                        {{ __('Load earlier messages') }}
                    </button>
                </template>

                <template x-if="! older.loading && ! older.more">
                    <span class="rc-earlier__top">{{ __('This is the beginning of the conversation.') }}</span>
                </template>
            </div>
        </template>

        <template x-for="(message, index) in messages" :key="message.id">
            {{-- The id is on the row because loading the page above has to put
                 the reading position back, and it does that by finding this
                 row again rather than by arithmetic. See `more()`. --}}
            <div :data-mid="message.id">
                <template x-if="opensDay(index)">
                    <div class="rc-day"><span x-text="dayOf(message)"></span></div>
                </template>

                <div :class="startsRun(index) ? 'rc-msg rc-msg--first' : 'rc-msg'">
                    <div class="rc-msg__gutter">
                        <template x-if="startsRun(index)">
                            <x-chat::avatar name="message.userName" image="message.userImage" />
                        </template>

                        <template x-if="! startsRun(index)">
                            <span class="rc-msg__time" x-text="at(message)"></span>
                        </template>
                    </div>

                    <div class="rc-msg__body">
                        <template x-if="startsRun(index)">
                            <div class="rc-msg__who">
                                <span class="rc-msg__name" :title="message.userName" x-text="message.userLabel"></span>
                                <span class="rc-msg__at" x-text="at(message)"></span>
                            </div>
                        </template>

                        <template x-if="message.text">
                            {{-- One tick sent, two delivered, two in colour read, at the
                                 end of the line it belongs to. Only on your own: nobody
                                 needs telling they have read what they can see.

                                 The text keeps `pre-wrap` on a span of its own, because
                                 on the line it would keep the newline between it and the
                                 tick and draw that too. --}}
                            <div class="rc-msg__line"><span class="rc-msg__text" x-html="linked(message.text)"></span><template x-if="message.mine && message.receipt"><span class="rc-tick" :class="message.receipt === 'read' && 'rc-tick--read'" :title="{ sent: '{{ __('Sent') }}', delivered: '{{ __('Delivered') }}', read: '{{ __('Read') }}' }[message.receipt]"><template x-if="message.receipt === 'sent'"><x-chat::icon name="tick" /></template><template x-if="message.receipt !== 'sent'"><x-chat::icon name="tick-double" /></template></span></template></div>
                        </template>

                        <template x-if="{{ $threads ? 'true' : 'false' }} && message.replies > 0">
                            <button
                                type="button"
                                class="rc-msg__thread"
                                @click="$store.chat.openThread(cid, message.id)"
                            >
                                <x-chat::icon name="thread" />
                                <span x-text="message.replies === 1 ? '1 {{ __('reply') }}' : message.replies + ' {{ __('replies') }}'"></span>
                            </button>
                        </template>

                        <template x-for="file in message.attachments" :key="file.url">
                            <div>
                                {{-- A picture opens over the page rather than
                                     in a tab: leaving chat to look at a
                                     photograph somebody sent, and then finding
                                     the way back, is not looking at it. --}}
                                <template x-if="file.kind === 'image'">
                                    <button
                                        type="button"
                                        class="rc-shot"
                                        @click="look(file, message)"
                                        :title="'{{ __('Open') }} — ' + file.title"
                                    >
                                        <img :src="file.url" :alt="file.title" loading="lazy">
                                    </button>
                                </template>

                                {{-- An address somebody pasted, as a reference
                                     to a page and not as the page's logo blown
                                     up to the width of the conversation. --}}
                                <template x-if="file.kind === 'file'">
                                    <a class="rc-file" :href="file.url" target="_blank" rel="noopener noreferrer">
                                        <x-chat::icon name="file" />
                                        <span x-text="file.title"></span>
                                    </a>
                                </template>
                            </div>
                        </template>

                        {{-- Reactions: an answer that is not a reply. Pressing
                             one somebody already put there adds yours; pressing
                             your own takes it off. Who reacted is on the hover. --}}
                        <template x-if="message.reactions.length > 0">
                            <div class="rc-reacts">
                                <template x-for="reaction in message.reactions" :key="reaction.type">
                                    <button
                                        type="button"
                                        class="rc-react"
                                        :class="reaction.mine && 'rc-react--mine'"
                                        :aria-pressed="reaction.mine ? 'true' : 'false'"
                                        :title="reaction.who.join(', ')"
                                        :disabled="! $store.chat.canReact(cid)"
                                        @click="react(message, reaction.type)"
                                    >
                                        <span class="rc-react__emoji" x-text="reaction.emoji"></span>
                                        <span x-text="reaction.count"></span>
                                    </button>
                                </template>

                            </div>
                        </template>
                    </div>

                    <template x-if="! message.deleted">
                        <div class="rc-msg__tools">
                            <template x-if="$store.chat.canReact(cid)">
                                <span class="rc-msg__reactTools">
                                    <template x-for="emoji in quick" :key="emoji">
                                        <button type="button" class="rc-icon-button rc-icon-button--sm rc-quick" @click="react(message, emoji)" :title="'{{ __('React with') }} ' + emoji" x-text="emoji"></button>
                                    </template>

                                    <button type="button" class="rc-icon-button rc-icon-button--sm" @click="pick($event, message)" title="{{ __('More emoji') }}">
                                        <x-chat::icon name="plus" />
                                    </button>
                                </span>
                            </template>

                            @if ($threads)
                            <button
                                type="button"
                                class="rc-icon-button rc-icon-button--sm"
                                @click="$store.chat.openThread(cid, message.id)"
                                title="{{ __('Reply in thread') }}"
                            >
                                <x-chat::icon name="reply" />
                            </button>
                            @endif

                            <template x-if="message.mine">
                                <button type="button" class="rc-icon-button rc-icon-button--sm" @click="remove(message)" title="{{ __('Delete') }}">
                                    <x-chat::icon name="trash" />
                                </button>
                            </template>
                        </div>
                    </template>
                </div>
            </div>
        </template>

        <template x-if="messages.length === 0">
            <div class="rc-empty">
                <div>
                    <x-chat::icon name="message" size="26" />
                    <strong>{{ __('No messages yet') }}</strong>
                    {{ __('Say something — they will see it straight away.') }}
                </div>
            </div>
        </template>
    </div>

    <div class="rc-foot">
        <span class="rc-typing" x-text="typing.length ? typing.join(', ') + ' {{ __('is typing…') }}' : ''"></span>
    </div>

    <template x-if="error">
        <p class="rc-error" x-text="error"></p>
    </template>

    <template x-if="! $store.chat.canSend(cid)">
        <p class="rc-composer rc-composer__hint">{{ __('You can read this channel. Only some members can post here.') }}</p>
    </template>

    <form class="rc-composer" x-show="$store.chat.canSend(cid)" @submit.prevent="send()">
        <div class="rc-composer__box">
            <textarea
                x-ref="field"
                x-model="text"
                rows="1"
                placeholder="{{ __('Write a message…') }}"
                @input="typingStarted(); grow($event.target)"
                @keydown.enter.prevent="$event.shiftKey ? (text += '\n') : send()"
            ></textarea>

            <div class="rc-composer__bar">
                <label class="rc-icon-button" title="{{ __('Attach a file — or drop one in, or paste a screenshot') }}">
                    <x-chat::icon name="paperclip" />
                    <input
                        type="file"
                        multiple
                        style="display: none"
                        accept="{{ implode(',', (array) config('chat.files.types', [])) }}"
                        @change="attach($event)"
                    >
                </label>

                {{-- The key, not the word for it. Drawn rather than typed as
                     ⏎ for the same reason every other glyph here is drawn:
                     on a machine without a font carrying it, it is a box. --}}
                <span class="rc-composer__hint">
                    <template x-if="uploading">
                        <span>{{ __('Uploading…') }}</span>
                    </template>

                    <template x-if="! uploading">
                        <span class="rc-composer__keys">
                            {{ __('Shift') }} +
                            <x-chat::icon name="enter" size="13" />
                            {{ __('for a new line') }}
                        </span>
                    </template>
                </span>

                <button type="submit" class="rc-icon-button rc-icon-button--send" :disabled="sending || text.trim() === ''" title="{{ __('Send') }}">
                    <x-chat::icon name="send" />
                </button>
            </div>
        </div>
    </form>
</div>
