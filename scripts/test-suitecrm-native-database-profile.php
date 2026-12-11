<?php
declare(strict_types=1);

require_once __DIR__.'/../services/suitecrm/email-audience/NativeEmailTransaction.php';

function databaseProfileCheck(bool $condition, string $label): void
{
    if (!$condition) throw new RuntimeException('Native database profile regression: '.$label);
}

$transaction = new ReflectionClass(ClawPilotNativeEmailTransaction::class);
$matches = $transaction->getMethod('matchesDatabaseProfile');
$legacy = 'suitecrm-8.10.1-mariadb-11.4.13-v1';
$shared = ClawPilotNativeEmailTransaction::SHARED_PROFILE;
databaseProfileCheck($shared === 'suitecrm-8.10.2-shared-mariadb-11.4-v1', 'explicit shared profile');
databaseProfileCheck($transaction->getConstant('DATABASE_PROFILES') === [
    $legacy => ['11.4.13'], $shared => ['11.4.13', '11.4.14'],
], 'only reviewed profiles and patch versions');

$checks = 0;
foreach (['11.4.13', '11.4.14'] as $patch) {
    foreach (['', '-ubu2404', '-1:11.4.14+maria~ubu2404'] as $suffix) {
        $version = $patch.'-MariaDB'.$suffix;
        databaseProfileCheck($matches->invoke(null, $shared, $version) === true, 'shared exact patch accepted');
        databaseProfileCheck($matches->invoke(null, $legacy, $version) === ($patch === '11.4.13'),
            'legacy profile retains exact 11.4.13 boundary');
        $checks += 2;
    }
}

foreach ([
    '11.4.12-MariaDB', '11.4.15-MariaDB', '11.4.140-MariaDB', '11.5.0-MariaDB',
    '11.5.1-MariaDB-ubu2404', '12.0.0-MariaDB', '8.0.40-MySQL',
    '11.4.14', '11.4.14-MySQL', '11.4.14-MariaDBExtra', '11.4.14-mariadb',
    '11.4.014-MariaDB', '011.4.14-MariaDB', '11.4.14.1-MariaDB',
    'prefix11.4.14-MariaDB', ' 11.4.14-MariaDB', "11.4.14-MariaDB\n",
    "11.4.14-MariaDB\0", '',
] as $version) {
    foreach ([$legacy, $shared] as $profile) {
        databaseProfileCheck($matches->invoke(null, $profile, $version) === false, 'unreviewed version refused');
        $checks++;
    }
}
foreach (['unknown', '', $shared.'-extra', 'suitecrm-8.10.2-shared-mariadb-11.4.15-v1'] as $profile) {
    databaseProfileCheck($matches->invoke(null, $profile, '11.4.14-MariaDB-ubu2404') === false,
        'unknown profile has no fallback');
    $checks++;
}

// Patch compatibility must not relax the transaction's existing limits or
// introduce an alternate path around the native database/session checks.
databaseProfileCheck($transaction->getConstant('SESSION_TIMEOUT_SECONDS') === 2, 'bounded database statements');
databaseProfileCheck($transaction->getConstant('COMMIT_DEADLINE_SECONDS') === 5, 'bounded commit deadline');
databaseProfileCheck($transaction->getConstant('MAX_POLICY_BYTES') === 8388608, 'bounded policy scan');
databaseProfileCheck($transaction->getConstant('MAX_ROW_BYTES') === 65536, 'bounded policy rows');
databaseProfileCheck($transaction->getConstant('TABLES') === [
    'acl_actions'=>5000, 'acl_roles'=>1000, 'acl_roles_actions'=>10000, 'acl_roles_users'=>10000,
    'aow_actions'=>1000, 'aow_conditions'=>1000, 'aow_workflow'=>1000, 'config'=>1000,
    'securitygroups'=>1000, 'securitygroups_acl_roles'=>10000, 'securitygroups_default'=>1000,
    'securitygroups_records'=>10000, 'securitygroups_users'=>10000, 'users'=>500,
], 'same complete policy fence');
$begin = $transaction->getMethod('begin');
$lines = file($begin->getFileName());
databaseProfileCheck(is_array($lines), 'read transaction source');
$source = implode('', array_slice($lines, $begin->getStartLine() - 1, $begin->getEndLine() - $begin->getStartLine() + 1));
foreach ([
    "self::matchesDatabaseProfile(\$profile['profile'], \$state['server_version'])",
    "\$state['database_name'] !== \$fence->database",
    "!in_array(\$state['isolation_level'], self::ISOLATIONS, true)",
    "\$fence->refuse('nested_or_manual_transaction')",
    "\$fence->execute('START TRANSACTION')",
    "\$fence->execute('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ')",
    '$fence->validateSchema()',
    '$fence->installSentinel()',
    '$fence->assertActive()',
    '$fence->lockAndHashPolicy()',
] as $guard) {
    databaseProfileCheck(str_contains($source, $guard), 'existing begin guard remains active');
}

fwrite(STDOUT, 'Native database profiles: '.$checks." exact compatibility checks passed; legacy profile and transaction fences unchanged.\n");
