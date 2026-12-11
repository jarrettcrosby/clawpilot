#!/usr/bin/env node
// Pure profile/runner checks. Native database behavior is a separate Linux gate.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {nativeDatabaseFixtureProfile,nativeSourceFixtureProfile} from './lib/native-runtime-fixture-profile.mjs'

assert.deepEqual(nativeDatabaseFixtureProfile(),{image:'mariadb:11.4.13',version:'11.4.13'})
assert.deepEqual(nativeDatabaseFixtureProfile('11.4.14'),{image:'mariadb:11.4.14',version:'11.4.14'})
assert.ok(Object.isFrozen(nativeDatabaseFixtureProfile('11.4.14')))
for(const value of ['11.4','11.4.15','11.5.0','latest','11.4.14-MariaDB','__proto__',null,{},['11.4.14']])
  assert.throws(()=>nativeDatabaseFixtureProfile(value))
assert.equal(nativeSourceFixtureProfile().version,'8.10.1')
assert.equal(nativeSourceFixtureProfile('8.10.2').sha256,'ac4693d10ea2d6cd20b3256098781d134599d88878fb24e8dc127038d624f5a8')
assert.ok(Object.isFrozen(nativeSourceFixtureProfile('8.10.2')))
for(const value of ['8.10','8.10.3','latest','__proto__',null,{},['8.10.2']])assert.throws(()=>nativeSourceFixtureProfile(value))

for(const option of ['--runtime-mariadb=11.4.15','--runtime-mariadb=11.4','--source-version=8.10.3']){
  const result=spawnSync(process.execPath,['scripts/test-suitecrm-native-acceptance.mjs',option],{encoding:'utf8',timeout:5000})
  assert.equal(result.status,1);assert.match(result.stderr,/Use --source-zip/)
}
for(const options of [['--runtime-mariadb=11.4.14'],['--source-version=8.10.2'],['--source-version=8.10.2','--remediation-candidate']]){
  const result=spawnSync(process.execPath,['scripts/test-suitecrm-native-acceptance.mjs',...options],{encoding:'utf8',timeout:5000})
  assert.equal(result.status,1);assert.match(result.stderr,/shared Email fixtures only/)
}
const workflow=readFileSync('.github/workflows/suitecrm-upgrade.yml','utf8')
assert.match(workflow,/mariadb: \['11\.4\.13', '11\.4\.14'\]/)
assert.match(workflow,/--source-version=8\.10\.2 --runtime-php=8\.3\.36/)
assert.match(workflow,/--runtime-mariadb=\$\{\{ matrix\.mariadb \}\} --shared-email-only/)
assert.match(workflow,/scripts\/test-suitecrm-native-database-profile\.php/)
assert.match(workflow,/scripts\/test-suitecrm-shared-email-diagnostic\.php/)
const fixture=readFileSync('scripts/fixtures/native-email-audience-real/acceptance.php','utf8')
assert.match(fixture,/\$fixtureSourceVersion='8\.10\.1'/)
assert.match(fixture,/getenv\('CLAWPILOT_NATIVE_FIXTURE_SHARED_EMAIL_ONLY'\)==='1'/)
assert.match(fixture,/CLAWPILOT_NATIVE_HELPERS_ONLY===true&&\$fixtureAppRoot==='\/app'/)
console.log('PASS explicit source and MariaDB fixture profiles preserve defaults, reject unknown versions, and limit new profiles to shared Email acceptance')
