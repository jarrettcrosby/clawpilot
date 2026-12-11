// Named local dependency profiles only. This does not relax source, native
// policy, matrix coverage or the five-second transaction deadline.
import assert from 'node:assert/strict'
const profiles=Object.freeze({
  '8.3.35':Object.freeze({image:'clawpilot-suitecrm-native-acceptance:8.10.1-php83',phpVersion:'8.3.35'}),
  '8.3.36':Object.freeze({image:'clawpilot-suitecrm-native-acceptance:8.10.1-php83-8.3.36',phpVersion:'8.3.36'}),
})
export function nativeRuntimeFixtureProfile(version='8.3.35'){
  assert.ok(typeof version==='string'&&Object.hasOwn(profiles,version),'Select an explicit supported PHP fixture profile: 8.3.35 or 8.3.36')
  return profiles[version]
}

const databases=Object.freeze({
  '11.4.13':Object.freeze({image:'mariadb:11.4.13',version:'11.4.13'}),
  '11.4.14':Object.freeze({image:'mariadb:11.4.14',version:'11.4.14'}),
})
export function nativeDatabaseFixtureProfile(version='11.4.13'){
  assert.ok(typeof version==='string'&&Object.hasOwn(databases,version),'Select an explicit supported MariaDB fixture profile: 11.4.13 or 11.4.14')
  return databases[version]
}

const sources=Object.freeze({
  '8.10.1':Object.freeze({version:'8.10.1',sha256:'b72da32ca7702452537cdd11e1157bc41a283accdadca66ef88f42684a571ef7'}),
  '8.10.2':Object.freeze({version:'8.10.2',sha256:'ac4693d10ea2d6cd20b3256098781d134599d88878fb24e8dc127038d624f5a8'}),
})
export function nativeSourceFixtureProfile(version='8.10.1'){
  assert.ok(typeof version==='string'&&Object.hasOwn(sources,version),'Select an explicit supported SuiteCRM fixture source: 8.10.1 or 8.10.2')
  return sources[version]
}
