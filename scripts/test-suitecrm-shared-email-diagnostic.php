<?php
declare(strict_types=1);
// Execute the actual route catch with synthetic exceptions. No network,
// database, OAuth credentials, or email records are involved.
require_once __DIR__.'/../services/suitecrm/email-audience/NativeEmailProjection.php';

final class SharedDiagnosticResponse
{
    public function withJson(array $body,int $status): array { return [$body,$status]; }
}
$route=file_get_contents(__DIR__.'/../services/suitecrm/email-audience/shared-worker-routes.php');
$start=strpos($route,'} catch(Throwable $error) {');
$end=strpos($route,'} finally {',$start);
if($start===false||$end===false)throw new RuntimeException('Route catch not found');
$catch=substr($route,$start+strlen('} catch(Throwable $error) {'),$end-$start-strlen('} catch(Throwable $error) {'));
foreach(['getMessage','getTrace','$command','$request','$body','->diagnostic'] as $forbidden) {
    if(str_contains($catch,$forbidden))throw new RuntimeException('Unsafe diagnostic source');
}
$run=eval('return static function(Throwable $error): array {$response=new SharedDiagnosticResponse;'.$catch.'};');
$log=tempnam(sys_get_temp_dir(),'cp-shared-diagnostic-');
if($log===false)throw new RuntimeException('No temporary log');
$previous=ini_get('error_log');
ini_set('error_log',$log);
try {
    $errors=[
        new ClawPilotNativeEmailTransactionRefused('unknown_database_profile','SECRET_DIAGNOSTIC'),
        new ClawPilotNativeEmailProjectionRefused('related_record_unavailable','SECRET_BODY'),
        new ClawPilotNativeEmailTransactionRefused("SECRET_TOKEN\nINJECTION"),
        new RuntimeException('SECRET_EXCEPTION'),
    ];
    foreach($errors as $error) {
        if($run($error)!==[['ok'=>false,'code'=>'SUITECRM_EMAIL_PROJECTION_HELD'],409]) {
            throw new RuntimeException('Public response changed');
        }
    }
    $text=file_get_contents($log);
    foreach(['unknown_database_profile','related_record_unavailable','unexpected_native_failure'] as $code) {
        if(!str_contains($text,'CLAWPILOT_SHARED_EMAIL_HELD='.$code))throw new RuntimeException('Missing safe hold code');
    }
    if(preg_match('/SECRET_|INJECTION/',$text))throw new RuntimeException('Private diagnostic leaked');
    echo "PASS shared Email route logs safe categories only and preserves opaque HTTP 409\n";
} finally {
    ini_set('error_log',(string)$previous);
    unlink($log);
}
