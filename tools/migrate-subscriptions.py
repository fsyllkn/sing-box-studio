#!/usr/bin/env python3
"""One-shot, private migration. Plan validates an isolated copy; apply needs the
new builder installed. Does not restart a service. Python is a maintenance-only
dependency, never part of module startup or WebUI.
"""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
TMP = '/data/data/com.termux/files/usr/tmp/opencode'
FRAGMENTS = ('base.json', 'dns.json', 'route.json', 'groups.json',
             'home-network.json', 'include-packages.json', 'policy.json',
             'home-wifi.json', 'rule-proxies.json', 'rule-mirror.json', '.home-profiles-v2')
PATH = re.compile(r'/data/adb/sh_singbox(?:_test(?:/defaults)?)?/providers/([A-Za-z0-9_.-]+\.(?:json|txt|ya?ml))')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, 'Duplicate JSON key; migration aborted')
        result[key] = value
    return result


def read(path):
    return json.loads(path.read_text(), object_pairs_hook=unique)


def safe_tree(root):
    require(root.is_dir() and not root.is_symlink(), 'Unsafe source directory')
    for path in root.rglob('*'):
        require(not path.is_symlink() and (path.is_dir() or path.is_file()), 'Unsafe source entry')
        require(path.name not in ('.policy-pending', '.home-settings-lock', '.app-whitelist-lock'),
                'Finish pending configuration edit before migration')


def fingerprint(root):
    safe_tree(root)
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in root.rglob('*') if p.is_file()}


def stable_inputs(files):
    # Remote cache refreshes are independent of saved settings. The migrated
    # copy is retained in full on rollback, including refreshed caches.
    return {k: v for k, v in files.items()
            if not re.fullmatch(r'subscriptions/[0-9a-f]{32}\.cache', k)}


def write(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    path.chmod(0o600)


@contextmanager
def locks(base):
    require(not (base/'runtime').is_symlink() and not (base/'runtime/action.lock').is_symlink(), 'Unsafe lock storage')
    with (base/'runtime/action.lock').open('a') as action:
        fd = os.open(base, os.O_RDONLY)
        try:
            fcntl.flock(action, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(not base.with_name(base.name+'.install-lock').exists(), 'Installation in progress')
            yield
        finally:
            os.close(fd)


def prepare(base, dest):
    cfg = dest/'config'
    require(not (cfg/'subscriptions/template').exists(), 'Already migrated; refusing to overwrite template')
    files = [p for p in cfg.iterdir() if p.is_file()]
    require(all(p.name in (*FRAGMENTS, 'providers.json') for p in files),
            'Unexpected file or existing backup in config; inspect manually')
    require(all((cfg/name).is_file() for name in FRAGMENTS[:6]), 'Missing base fragments')
    original = read(cfg/'providers.json')
    require(isinstance(original, list) and original, 'Primary provider inventory must be a nonempty array')
    store = cfg/'subscriptions'
    store.mkdir(exist_ok=True, mode=0o700)
    index = store/'index.json'
    entries = read(index) if index.exists() else []
    require(isinstance(entries, list), 'Invalid secondary inventory')
    tags = {v['tag'] for v in entries}
    require(len(tags) == len(entries), 'Duplicate secondary tags')
    counts = {'local': 0, 'remote': 0, 'existing': len(entries), 'backups': len(files)}
    for item in original:
        require(isinstance(item, dict) and item.get('type') in ('local', 'remote'), 'Unsupported source type')
        require(not (set(item) - {'tag', 'type', 'path', 'url', 'update_interval', 'enabled', 'health_check', 'http_client'}),
                'Unsupported source fields; refusing lossy migration')
        require(item['tag'] not in tags, 'Source name collision; resolve manually before migration')
        tags.add(item['tag'])
        match = PATH.fullmatch(item.get('path', ''))
        require(match is not None, 'Unsupported provider path')
        src = base/'providers'/match[1]
        remote = item['type'] == 'remote'
        require(not src.is_symlink() and (src.is_file() or (remote and not src.exists())), 'Unsafe or missing local provider')
        filename = uuid.uuid4().hex + ('.cache' if remote else Path(match[1]).suffix)
        row = {'tag': item['tag'], 'file': filename}
        if remote:
            row.update(url=item['url'], update_interval=item.get('update_interval', '24h'))
        options = {key: item[key] for key in ('health_check', 'http_client', 'enabled') if key in item}
        if options:
            row['options'] = options
        if src.exists():
            shutil.copy2(src, store/filename)
            (store/filename).chmod(0o600)
        entries.append(row)
        counts[item['type']] += 1
    template = store/'template'
    template.mkdir(mode=0o700)
    for p in files:
        require(not p.with_name(p.name+'.bak').exists(), 'Backup collision')
        if p.name != 'providers.json':
            shutil.copy2(p, template/p.name)
        p.rename(p.with_name(p.name+'.bak'))
    write(index, entries)
    return counts


def build(stage, log):
    env = dict(os.environ, SH_SINGBOX_BASE=str(stage), SH_BUILD_DRY_RUN='0')
    with log.open('w') as output:
        p = subprocess.run(['/system/bin/sh', str(stage/'scripts/build-yq.sh')], env=env,
                           stdout=output, stderr=subprocess.STDOUT, timeout=40)
    require(p.returncode == 0, 'Core validation failed; private diagnostic retained with transaction')
    require('provider source: user' in log.read_text(), 'Validation unexpectedly used fallback or setup mode')
    return read(stage/'runtime/config.json')


def migrate(base, apply=False):
    require(base.is_absolute() and not base.is_symlink(), 'Use an absolute, regular data directory')
    os.umask(0o077)
    with locks(base):
        if apply:
            for name in ('build-yq.sh', 'subscription-sources.sh'):
                require((base/'scripts'/name).read_bytes() == (ROOT/'test-module-src/scripts'/name).read_bytes(),
                        'Install the matching module version before applying migration')
        before = fingerprint(base/'config')
        for name in ('defaults', 'providers'):
            safe_tree(base/name)
        txn = base/'migration-backups'/time.strftime('%Y%m%d-%H%M%S-')
        txn = txn.with_name(txn.name+uuid.uuid4().hex[:8]) if apply else Path(tempfile.mkdtemp(prefix='subscription-plan.', dir=TMP))
        if apply:
            require(not (base/'migration-backups').is_symlink(), 'Unsafe backup storage')
            txn.mkdir(parents=True, mode=0o700)
        stage = txn/'validation'
        succeeded = False
        try:
            stage.mkdir(mode=0o700)
            for name in ('config', 'defaults', 'providers'):
                shutil.copytree(base/name, stage/name)
            (stage/'bin').mkdir()
            for name in ('sing-box', 'yq'):
                (stage/'bin'/name).symlink_to(base/'bin'/name)
            (stage/'runtime').mkdir()
            shutil.copytree(ROOT/'test-module-src/scripts', stage/'scripts')
            old = build(stage, txn/'before.log')
            counts = prepare(base, stage)
            new = build(stage, txn/'after.log')
            for key in ('dns', 'route', 'inbounds', 'log', 'experimental'):
                require(old.get(key) == new.get(key), 'Migration changed a non-node configuration section')
            require([o['tag'] for o in old['outbounds']] == [o['tag'] for o in new['outbounds']],
                    'Migration changed group identities')
            require(all((stage/'config'/(name+'.bak')).read_bytes() == (base/'config'/name).read_bytes()
                        for name in before if '/' not in name), 'Backup verification failed')
            if apply:
                for name in ('sing-box', 'yq'):
                    (stage/'bin'/name).unlink()
                require(before == fingerprint(base/'config'), 'Source changed during validation')
                write(txn/'journal.json', {'version': 1, 'state': 'prepared', 'counts': counts, 'before': before})
                (base/'config').rename(txn/'config.before')
                try:
                    (stage/'config').rename(base/'config')
                except BaseException:
                    (txn/'config.before').rename(base/'config')
                    raise
                write(txn/'journal.json', {'version': 1, 'state': 'committed', 'counts': counts, 'before': before,
                                           'after': fingerprint(base/'config')})
                shutil.rmtree(stage, ignore_errors=True)
                counts['transaction'] = txn.name
            counts['result'] = 'committed; manual Action required' if apply else 'isolated validation passed; live config unchanged'
            succeeded = True
            return counts
        finally:
            if not apply and succeeded:
                shutil.rmtree(txn)
            elif not succeeded:
                for name in ('sing-box', 'yq'):
                    link = stage/'bin'/name
                    if link.is_symlink():
                        link.unlink()
                print('Private diagnostic directory:', txn)


def rollback(base, token):
    require(re.fullmatch(r'[0-9]{8}-[0-9]{6}-[a-f0-9]{8}', token or '') is not None, 'Invalid transaction ID')
    txn = base/'migration-backups'/token
    require(not (base/'migration-backups').is_symlink() and not txn.is_symlink(), 'Unsafe transaction storage')
    with locks(base):
        journal = read(txn/'journal.json')
        require(journal['state'] in ('prepared', 'committed'), 'Transaction is not recoverable')
        require(fingerprint(txn/'config.before') == journal['before'], 'Before-image checksum mismatch')
        if (base/'config').exists():
            if journal['state'] == 'committed':
                require(stable_inputs(fingerprint(base/'config')) == stable_inputs(journal['after']), 'Configuration edited after migration; refusing rollback')
            require(not (txn/'config.migrated').exists(), 'Rollback target already exists')
            (base/'config').rename(txn/'config.migrated')
        (txn/'config.before').rename(base/'config')
        journal['state'] = 'rolled-back'
        write(txn/'journal.json', journal)
    return {'result': 'rolled back; manual Action required', 'transaction': token}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=('plan', 'apply', 'rollback'))
    parser.add_argument('--base', type=Path, required=True)
    parser.add_argument('--transaction')
    args = parser.parse_args()
    try:
        result = rollback(args.base, args.transaction) if args.operation == 'rollback' else migrate(args.base, args.operation == 'apply')
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        # Do not print parser values or node/URL-bearing subprocess output.
        print('Migration aborted:', type(error).__name__, str(error) if isinstance(error, ValueError) else 'inspect private state')
        raise SystemExit(1)


if __name__ == '__main__':
    main()
