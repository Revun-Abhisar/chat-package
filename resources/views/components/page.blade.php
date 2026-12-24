{{--
    The page: every conversation in one place, and where channels are made.

    Navigation is sections with headers — Channels, Direct messages — the way
    every chat application does it, because that is what people already know.
    Tabs would make somebody choose a category before they can see their own
    conversations.
--}}
<div class="rc-page" x-data="chatPage()" x-cloak>
    <aside class="rc-rail">
        <div class="rc-rail__head">
            <div class="rc-rail__title">
                <span>{{ __('Chat') }}</span>

                <button type="button" class="rc-icon-button rc-icon-button--dark" title="{{ __('New message') }}" @click="pick('person')">
                    <x-chat::icon name="plus" />
                </button>
            </div>

            <label class="rc-search">
                <x-chat::icon name="search" />
                <input type="search" x-model="search" placeholder="{{ __('Search') }}">
            </label>

            {{-- Said in words where the portal asks for the group tools: the
                 + beside *Channels* was the only way in, and it was missed. --}}
            <template x-if="$store.chat.abilities['group-tools'] && $store.chat.abilities['create-channel']">
                <button type="button" class="rc-button rc-button--primary rc-rail__new" @click="pick('channel')">
                    <x-chat::icon name="plus" /> {{ __('New channel') }}
                </button>
            </template>
        </div>

        <div class="rc-rail__list">
            <div class="rc-rail__section">
                {{-- The header folds the section; the + starts something. Two
                     jobs on one button is how a header that should collapse a
                     list opens a dialogue instead. --}}
                <div class="rc-rail__header">
                    <button type="button" class="rc-rail__toggle" @click="folded.channels = ! folded.channels">
                        <span class="rc-rail__caret" :class="folded.channels && 'rc-rail__caret--folded'">
                            <x-chat::icon name="chevron-down" size="14" />
                        </span>
                        <span>{{ __('Channels') }}</span>
                    </button>

                    <template x-if="$store.chat.abilities['create-channel']">
                        <button type="button" class="rc-rail__add" title="{{ __('New channel') }}" @click="pick('channel')">
                            <x-chat::icon name="plus" />
                        </button>
                    </template>
                </div>

                <template x-for="conversation in (folded.channels ? [] : channels)" :key="conversation.cid">
                    <button
                        type="button"
                        class="rc-row"
                        :class="[$store.chat.active === conversation.cid && 'rc-row--on', conversation.unread > 0 && 'rc-row--unread']"
                        @click="open(conversation.cid)"
                    >
                        <span class="rc-row__icon"><x-chat::icon name="hash" /></span>
                        <span class="rc-row__title" x-text="conversation.title"></span>
                        <template x-if="conversation.unread > 0">
                            <span class="rc-pill" x-text="conversation.unread"></span>
                        </template>
                    </button>
                </template>

                <template x-if="channels.length === 0 && ! folded.channels">
                    <p class="rc-rail__none">{{ __('No channels yet') }}</p>
                </template>
            </div>

            <div class="rc-rail__section">
                <div class="rc-rail__header">
                    <button type="button" class="rc-rail__toggle" @click="folded.direct = ! folded.direct">
                        <span class="rc-rail__caret" :class="folded.direct && 'rc-rail__caret--folded'">
                            <x-chat::icon name="chevron-down" size="14" />
                        </span>
                        <span>{{ __('Direct messages') }}</span>
                    </button>

                    <button type="button" class="rc-rail__add" title="{{ __('Message someone') }}" @click="pick('person')">
                        <x-chat::icon name="plus" />
                    </button>
                </div>

                <template x-for="conversation in (folded.direct ? [] : direct)" :key="conversation.cid">
                    <button
                        type="button"
                        class="rc-row"
                        :class="[$store.chat.active === conversation.cid && 'rc-row--on', conversation.unread > 0 && 'rc-row--unread']"
                        @click="open(conversation.cid)"
                    >
                        <x-chat::avatar name="conversation.title" image="conversation.image" online="conversation.online" size="sm" />

                        <span class="rc-row__title" x-text="conversation.title"></span>

                        <template x-if="conversation.unread > 0">
                            <span class="rc-pill" x-text="conversation.unread"></span>
                        </template>
                    </button>
                </template>

                <template x-if="direct.length === 0 && ! folded.direct">
                    <p class="rc-rail__none">{{ __('Nobody yet') }}</p>
                </template>
            </div>

            <template x-if="! $store.chat.ready && ! $store.chat.failed">
                <p class="rc-rail__none">{{ __('Connecting…') }}</p>
            </template>

            <template x-if="$store.chat.failed">
                <p class="rc-rail__none">{{ __('Chat is not available on this account.') }}</p>
            </template>
        </div>
    </aside>

    <section class="rc-main">
        <template x-if="current">
            <div class="rc-room">
                <header class="rc-main__head">
                    <template x-if="current.type === 'team'">
                        <span class="rc-room__hash"><x-chat::icon name="hash" size="20" /></span>
                    </template>

                    <template x-if="current.type !== 'team'">
                        <x-chat::avatar name="current.title" image="current.image" online="current.online" />
                    </template>

                    {{-- The name, and under it who is in here. The count is the
                         button: "2 members" that cannot say which two is an
                         instruction to go and ask somebody. --}}
                    <button type="button" class="rc-main__title" @click="details = current.seesMembers && ! details">
                        <strong x-text="current.title"></strong>
                        <span x-text="$store.chat.subtitle(current)"></span>
                    </button>

                    {{-- The faces and the list are the maker's alone
                         (`seesMembers`): everybody else sees the count. --}}
                    <template x-if="current.type === 'team' && current.seesMembers">
                        <button type="button" class="rc-faces" @click="details = ! details" title="{{ __('Who is in here') }}">
                            <template x-for="person in current.people.slice(0, 4)" :key="person.id">
                                <x-chat::avatar name="person.name" image="person.image" size="sm" />
                            </template>

                            <template x-if="current.members > 4">
                                <span class="rc-faces__more" x-text="'+' + (current.members - 4)"></span>
                            </template>
                        </button>
                    </template>

                    {{-- Adding people is the maker's alone, like the list. --}}
                    <template x-if="current.type === 'team' && current.mine && $store.chat.abilities['create-channel']">
                        <button type="button" class="rc-icon-button" title="{{ __('Add people') }}" @click="pick('members')">
                            <x-chat::icon name="people" />
                        </button>
                    </template>

                    <template x-if="$store.chat.abilities['call']">
                        <button
                            type="button"
                            class="rc-icon-button rc-icon-button--call"
                            title="{{ __('Start a call') }}"
                            @click="$store.calls.start(current.cid, current.memberIds, current.title)"
                        >
                            <x-chat::icon name="phone" />
                        </button>
                    </template>

                    <button type="button" class="rc-icon-button" title="{{ __('Open in a floating window') }}" @click="$store.chat.openBox(current.cid)">
                        <x-chat::icon name="expand" />
                    </button>
                </header>

                {{-- Keyed on the conversation, so switching rebuilds it rather
                     than showing one channel's messages under another's name. --}}
                <template x-for="cid in [$store.chat.active]" :key="cid">
                    <x-chat::conversation for="cid" />
                </template>
            </div>
        </template>

        <template x-if="! current">
            <div class="rc-empty">
                <div>
                    <x-chat::icon name="message" size="28" />
                    <strong>{{ __('Nothing open') }}</strong>
                    {{ __('Pick a conversation, or start one.') }}
                    <button type="button" class="rc-button rc-button--primary" style="margin-top: 14px" @click="pick('person')">
                        {{ __('Message someone') }}
                    </button>
                </div>
            </div>
        </template>

        {{-- Who is in the room, by name. --}}
        <template x-if="current && details && current.seesMembers">
            <aside class="rc-details">
                <div class="rc-details__head">
                    <strong>{{ __('Details') }}</strong>
                    <button type="button" class="rc-icon-button" @click="details = false" title="{{ __('Close') }}">
                        <x-chat::icon name="close" />
                    </button>
                </div>

                <p class="rc-details__label" x-text="current.members + ' {{ __('members') }}'"></p>

                <div class="rc-details__list">
                    <template x-for="person in current.people" :key="person.id">
                        <div class="rc-person rc-person--flat">
                            <x-chat::avatar name="person.name" image="person.image" online="person.online" size="sm" />

                            <span class="rc-person__name">
                                <strong x-text="person.name + (person.you ? ' {{ __('(you)') }}' : '')"></strong>
                                <span x-text="person.email"></span>
                            </span>

                            <template x-if="! person.you">
                                <button type="button" class="rc-icon-button rc-icon-button--sm" title="{{ __('Message them') }}"
                                        @click="messagePerson(person.id)">
                                    <x-chat::icon name="message" />
                                </button>
                            </template>

                            {{-- Only the channel's maker, and never themselves:
                                 leaving is not removing somebody. --}}
                            <template x-if="current.type === 'team' && current.mine && ! person.you">
                                <button type="button" class="rc-icon-button rc-icon-button--sm" title="{{ __('Remove from channel') }}"
                                        @click="removePerson(person)">
                                    <x-chat::icon name="close" />
                                </button>
                            </template>
                        </div>
                    </template>
                </div>

                <template x-if="current.type === 'team' && current.mine && $store.chat.abilities['create-channel']">
                    <div class="rc-details__foot">
                        <button type="button" class="rc-button" @click="pick('members')">{{ __('Add people') }}</button>
                    </div>
                </template>

                {{-- Everybody out and the channel gone, in one act. Its maker's
                     alone, and only where the portal has
                     `chat.group_tools` on. --}}
                <template x-if="current.type === 'team' && $store.chat.abilities['group-tools'] && current.mine">
                    <div class="rc-details__foot">
                        <button type="button" class="rc-button rc-button--danger" @click="askDestroy()">{{ __('Destroy channel') }}</button>
                    </div>
                </template>
            </aside>
        </template>
    </section>

    {{-- One sheet for all three: message somebody, make a channel, add people.

         Closing is the backdrop's own click, not `@click.outside`: the sheet
         is created while the opening click is still travelling up the page, so
         a document-level listener hears that very click and shuts the sheet in
         the same breath it was opened in. --}}
    {{-- Taking somebody out of a channel. --}}
    <template x-if="removing">
        <div class="rc-modal" @keydown.escape.window="removing = null" @click.self="removing = null">
            <div class="rc-modal__card">
                <div class="rc-modal__head">
                    <p class="rc-modal__title">{{ __('Remove from channel') }}</p>

                    <button type="button" class="rc-icon-button" @click="removing = null" title="{{ __('Close') }}">
                        <x-chat::icon name="close" />
                    </button>
                </div>

                <p class="rc-note">
                    {{ __('Remove') }} <strong x-text="removing.name"></strong> {{ __('from this channel? They will no longer see it or its messages.') }}
                </p>

                <template x-if="removeError">
                    <p class="rc-error" style="padding: 0" x-text="removeError"></p>
                </template>

                <div class="rc-actions">
                    <button type="button" class="rc-button" @click="removing = null">{{ __('Cancel') }}</button>
                    <button type="button" class="rc-button rc-button--danger" :disabled="removeBusy" @click="removeConfirmed()"
                            x-text="removeBusy ? '{{ __('Removing…') }}' : '{{ __('Remove') }}'"></button>
                </div>
            </div>
        </div>
    </template>

    {{-- Destroy, confirmed by typing the channel's name. --}}
    <template x-if="destroying">
        <div class="rc-modal" @keydown.escape.window="destroying = null" @click.self="destroying = null">
            <div class="rc-modal__card">
                <div class="rc-modal__head">
                    <p class="rc-modal__title">{{ __('Destroy channel') }}</p>

                    <button type="button" class="rc-icon-button" @click="destroying = null" title="{{ __('Close') }}">
                        <x-chat::icon name="close" />
                    </button>
                </div>

                <p class="rc-note">
                    <span x-text="'&quot;' + destroying.title + '&quot; '"></span>{{ __('is deleted for all') }}
                    <span x-text="destroying.members"></span> {{ __('members. This cannot be undone.') }}
                </p>

                <div class="rc-field">
                    <label for="rc-destroy-name">{{ __('Type the channel name to confirm') }}</label>
                    <input id="rc-destroy-name" type="text" x-model="destroyTyped" autofocus @keydown.enter="destroyConfirmed()">
                </div>

                <template x-if="destroyError">
                    <p class="rc-error" style="padding: 0" x-text="destroyError"></p>
                </template>

                <div class="rc-actions">
                    <button type="button" class="rc-button" @click="destroying = null">{{ __('Cancel') }}</button>
                    <button type="button" class="rc-button rc-button--danger" :disabled="! destroyMatches || destroyBusy" @click="destroyConfirmed()"
                            x-text="destroyBusy ? '{{ __('Destroying…') }}' : '{{ __('Destroy') }}'"></button>
                </div>
            </div>
        </div>
    </template>

    <template x-if="picking">
        <div class="rc-modal" @keydown.escape.window="picking = false" @click.self="picking = false">
            <div class="rc-modal__card">
                <div class="rc-modal__head">
                    <p class="rc-modal__title"
                       x-text="picking === 'channel' ? '{{ __('New channel') }}' : (picking === 'members' ? '{{ __('Add people') }}' : '{{ __('New message') }}')"></p>

                    <button type="button" class="rc-icon-button" @click="picking = false" title="{{ __('Close') }}">
                        <x-chat::icon name="close" />
                    </button>
                </div>

                <template x-if="picking === 'channel'">
                    <div class="rc-field">
                        <label for="rc-name">{{ __('Channel name') }}</label>
                        <input id="rc-name" type="text" x-model="form.name" placeholder="{{ __('maintenance, leasing-toronto…') }}" autofocus>
                    </div>
                </template>

                <label class="rc-search rc-search--light">
                    <x-chat::icon name="search" />
                    <input type="text" placeholder="{{ __('Search people by name or email') }}" @input.debounce.300ms="loadPeople($event.target.value)">
                </label>

                {{-- **Building a group fast** (`chat.group_tools`): whole
                     teams, everybody the search found, a pasted list, and who
                     is chosen so far. --}}
                <template x-if="groupTools">
                    <div class="rc-quick">
                        <template x-if="quickSets.length">
                            <div>
                                <p class="rc-quick__label">{{ __('Add a whole team') }}</p>
                                <div class="rc-quick__chips">
                                    <template x-for="set in quickSets" :key="set.label">
                                        <button type="button" class="rc-chip" :disabled="set.left === 0" @click="addAll(set.ids)"
                                                :title="set.left === 0 ? '{{ __('Everybody here is added') }}' : ''">
                                            <span x-text="set.label"></span>
                                            <span class="rc-chip__count" x-text="set.left === 0 ? '✓' : '+' + set.left"></span>
                                        </button>
                                    </template>
                                </div>
                            </div>
                        </template>

                        <div class="rc-quick__row">
                            <button type="button" class="rc-link" :disabled="shownLeft === 0" @click="selectAllShown()"
                                    x-text="'{{ __('Select all shown') }} (' + shownLeft + ')'"></button>
                            <button type="button" class="rc-link" @click="pasteOpen = ! pasteOpen">{{ __('Paste email addresses') }}</button>
                        </div>

                        <template x-if="pasteOpen">
                            <div class="rc-quick__paste">
                                <textarea rows="3" x-model="pasted" placeholder="{{ __('Paste addresses, one per line or separated by commas') }}"></textarea>
                                <button type="button" class="rc-button" :disabled="pasted.trim() === ''" @click="addPasted()">{{ __('Add these') }}</button>
                                <template x-if="pasteNote">
                                    <p class="rc-note" x-text="pasteNote"></p>
                                </template>
                            </div>
                        </template>

                        <template x-if="chosen.length">
                            <div>
                                <p class="rc-quick__label">
                                    <span x-text="chosen.length + ' {{ __('chosen') }}'"></span>
                                    <button type="button" class="rc-link" @click="chosen = []">{{ __('Clear') }}</button>
                                </p>
                                <div class="rc-quick__chips rc-quick__chips--chosen">
                                    <template x-for="person in chosenPeople" :key="person.id">
                                        <button type="button" class="rc-chip rc-chip--chosen" @click="toggle(person.id)" title="{{ __('Take them off') }}">
                                            <span x-text="person.name"></span>
                                            <span class="rc-chip__count">×</span>
                                        </button>
                                    </template>
                                </div>
                            </div>
                        </template>
                    </div>
                </template>

                <div class="rc-people">
                    <template x-for="(group, key) in people" :key="key">
                        <div>
                            <p class="rc-people__group" x-text="group.label"></p>

                            <template x-for="person in group.people" :key="person.id">
                                <button
                                    type="button"
                                    class="rc-person"
                                    :class="[chosen.includes(person.id) && 'rc-person--chosen', already(person.id) && 'rc-person--already']"
                                    :disabled="already(person.id)"
                                    @click="picking === 'person' ? messagePerson(person.id) : toggle(person.id)"
                                >
                                    <x-chat::avatar name="person.name" image="person.image" online="person.online" size="sm" />

                                    <span class="rc-person__name">
                                        <strong x-text="person.name"></strong>
                                        <span x-text="[[person.department, person.title].filter(Boolean).join(' - '), person.email].filter(Boolean).join(' · ')"></span>
                                    </span>

                                    <template x-if="already(person.id)">
                                        <span class="rc-person__already">{{ __('Already here') }}</span>
                                    </template>

                                    <template x-if="chosen.includes(person.id)">
                                        <span class="rc-person__tick">✓</span>
                                    </template>
                                </button>
                            </template>
                        </div>
                    </template>

                    <template x-if="loading">
                        <p class="rc-note" style="padding: 16px">{{ __('Looking…') }}</p>
                    </template>

                    <template x-if="! loading && Object.keys(people).length === 0">
                        <p class="rc-note" style="padding: 16px">{{ __('Nobody found.') }}</p>
                    </template>
                </div>

                <template x-if="error">
                    <p class="rc-error" style="padding: 0" x-text="error"></p>
                </template>

                <template x-if="picking === 'person'">
                    <p class="rc-note">{{ __('Click somebody to start a conversation with them.') }}</p>
                </template>

                <template x-if="picking !== 'person'">
                    <div class="rc-actions">
                        <button type="button" class="rc-button" @click="picking = false">{{ __('Cancel') }}</button>

                        <template x-if="picking === 'channel'">
                            <button type="button" class="rc-button rc-button--primary" @click="create()">{{ __('Create channel') }}</button>
                        </template>

                        <template x-if="picking === 'members'">
                            <button type="button" class="rc-button rc-button--primary" :disabled="chosen.length === 0" @click="addChosen()">
                                {{ __('Add') }}
                            </button>
                        </template>
                    </div>
                </template>
            </div>
        </div>
    </template>
</div>
