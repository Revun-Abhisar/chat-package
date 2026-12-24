<?php

namespace Revun\Chat\Console;

use Illuminate\Console\Command;
use Revun\Chat\Stream;

/**
 * Deletes channels by id, for the ones nobody can reach from the screen —
 * the four left empty on 24 Dec 2026, when Destroy took everybody out and
 * then had its delete refused (the api_key was going in a body Stream never
 * reads). Says what each one is first; deletes nothing without `--apply`.
 */
final class DestroyChannel extends Command
{
    protected $signature = 'chat:destroy-channel
        {ids* : Channel ids (c_…) or cids (team:c_…)}
        {--apply : Delete them. Without this nothing is sent.}';

    protected $description = 'Delete chat channels by id (Stream soft delete)';

    public function handle(Stream $stream): int
    {
        foreach ((array) $this->argument('ids') as $given) {
            [$type, $id] = str_contains($given, ':') ? explode(':', $given, 2) : ['team', $given];

            $answer = $stream->post("channels/{$type}/{$id}/query", ['state' => true, 'messages' => ['limit' => 0], 'members' => ['limit' => 300]]);

            if ($answer === null) {
                $this->warn("{$type}:{$id} — not found, or Stream refused to say.");

                continue;
            }

            $name = (string) data_get($answer, 'channel.name', '(no name)');
            $members = count((array) data_get($answer, 'members', []));
            $this->line("{$type}:{$id} — \"{$name}\", {$members} members");

            if (! $this->option('apply')) {
                continue;
            }

            $this->line($stream->delete("channels/{$type}/{$id}") !== null ? '  deleted' : '  <error>Stream refused the delete</error>');
        }

        if (! $this->option('apply')) {
            $this->comment('Nothing sent. Run again with --apply to delete them.');
        }

        return self::SUCCESS;
    }
}
