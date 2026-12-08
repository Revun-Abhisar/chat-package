<?php

namespace Revun\Chat\Console;

use Illuminate\Console\Command;
use Revun\Chat\Contracts\ParticipantDirectory;
use Revun\Chat\Stream;
use Revun\Chat\StreamUsers;

/**
 * Puts this portal's people into the shared directory.
 *
 * Run once when chat is switched on, and nightly afterwards. The token endpoint
 * already syncs whoever signs in, which covers the people who use chat — this
 * covers the rest, so somebody can be *found* and written to before they have
 * ever opened it.
 *
 * Three portals run this against one Stream application, and none of them can
 * tread on the others: each writes the fields it owns and adds itself to the
 * shared ones.
 */
final class SyncParticipants extends Command
{
    protected $signature = 'chat:sync
        {--limit= : Stop after this many, for a first look (leavers are not touched)}
        {--dry-run : Write nobody; say who would be synced and who would be taken out}';

    protected $description = 'Sync this portal’s chat people into the shared Stream directory';

    public function handle(ParticipantDirectory $directory, StreamUsers $users, Stream $stream): int
    {
        if (! $stream->configured()) {
            $this->components->warn('Chat is not configured: set STREAM_KEY and STREAM_SECRET.');

            return self::SUCCESS;
        }

        $limit = (int) ($this->option('limit') ?: 0);
        $dryRun = (bool) $this->option('dry-run');
        $synced = 0;
        $keep = [];

        foreach ($directory->all() as $person) {
            $keep[$dryRun ? \Revun\Chat\Identity::forEmail($person->chatEmail()) : $users->sync($person, force: true)] = true;
            $synced++;

            if ($limit > 0 && $synced >= $limit) {
                break;
            }
        }

        /*
         * **And the people who have gone.** Only after a complete pass — with
         * `--limit` the list of who is still here is partial, and everybody
         * after the cut would read as a leaver.
         */
        if ($limit === 0) {
            $done = $users->prune($keep, $directory, $dryRun);

            foreach (['stepped_back' => 'Taken out of this portal', 'deactivated' => 'Deactivated in Stream (no portal holds them)', 'reactivated' => 'Reactivated in Stream'] as $key => $words) {
                if ($done[$key] !== []) {
                    $this->components->twoColumnDetail(
                        ($dryRun ? 'Would be — ' : '').$words.' ('.count($done[$key]).')',
                        implode(', ', array_slice($done[$key], 0, 25)).(count($done[$key]) > 25 ? ', …' : ''),
                    );
                }
            }
        }

        if ($dryRun) {
            $this->components->info(sprintf('%d people would be synced. Nothing was written.', $synced));

            return self::SUCCESS;
        }

        $this->components->info(sprintf(
            '%d people synced as %s.',
            $synced - $users->refused(),
            (string) config('chat.organisation'),
        ));

        /*
         * Said out loud, because the old wording was a lie that cost real
         * time: Stream refusing every write is a line in the log file, and
         * this command went on reporting the number of people it had *looked
         * at* as the number it had synced. A directory can stop updating
         * altogether while this says it worked.
         */
        if ($users->refused() > 0) {
            $this->components->error(sprintf(
                '%d of them were refused by Stream and are unchanged — the reason is in the log (Stream refused a request).',
                $users->refused(),
            ));

            return self::FAILURE;
        }

        return self::SUCCESS;
    }
}
