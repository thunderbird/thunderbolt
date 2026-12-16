"""Local deterministic checks. Uses only temporary files under this skill; no live DB/clipboard."""
import argparse
import base64
import importlib.util
import json
import os
import shlex
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / 'scripts'


def run(args, **kwargs):
    """Capture subprocess output; assertions print no private inputs."""
    return subprocess.run(args, capture_output=True, text=True, timeout=20, **kwargs)


def write_list(directory, files):
    """Write a --files-from fixture and return its path."""
    path = directory / f'files-{len(list(directory.iterdir()))}.txt'
    path.write_text('\n'.join(files) + '\n')
    return path


def main():
    argparse.ArgumentParser(description=__doc__, epilog='Output: assertion summaries. Side effects: disposable fixtures/mocks under tests/, removed after execution; no installs or service startup.').parse_args()
    for script in sorted(SCRIPTS.iterdir()):
        if not script.is_file() or script.suffix not in ('.sh', '.py', '.mjs'):
            continue
        interpreter = 'bash' if script.suffix == '.sh' else 'python3' if script.suffix == '.py' else 'node'
        result = run([interpreter, str(script), '--help'])
        assert result.returncode == 0 and 'usage' in (result.stdout + result.stderr).lower(), script.name
    print('PASS: every helper --help')
    spec = importlib.util.spec_from_file_location('validation_otp', SCRIPTS / 'otp.py')
    otp = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(otp)
    # Synthetic digit strings only; no live sign-in codes are read or persisted.
    text = '[DEV] Verify URL (no email sent): http://localhost/auth/verify?email=one%40example.test&otp=87654321\n[DEV] OTP code: 87654321\n[DEV] Verify URL (no email sent): http://localhost/auth/verify?email=two%40example.test&otp=23456789\n'
    assert otp.newest_code(text, 'ONE@example.test') == '87654321'
    assert otp.newest_code(text, 'missing@example.test') is None
    assert otp.newest_code('[DEV] OTP code: 87654321', 'one@example.test') is None
    print('PASS: OTP identity matching; no unpaired/global code fallback')
    with tempfile.TemporaryDirectory(dir=ROOT/'tests', prefix='helper-check-') as temp:
        tmp = Path(temp)
        log = tmp / 'backend.log'
        log.write_text('stack ready\n')
        command = ['bash', str(SCRIPTS/'log-marks.sh'), '--log', str(log)]
        before = run([*command, 'mark', 'before'])
        assert before.returncode == 0
        fixture = (ROOT/'tests/fixtures/proxy-colored.txt').read_bytes()
        log.write_bytes(fixture)
        after = run([*command, 'mark', 'after'])
        assert after.returncode == 0
        events = run([*command, 'events', 'before', 'after'])
        assert events.returncode == 0, events.stderr
        assert events.stdout.splitlines() == ['GET api.example.test 200', 'POST chat.example.test 429', 'POST api.example.test 201']
        print('PASS: multiline ANSI/JSON proxy fixture ->')
        print(events.stdout.strip())
        print(events.stderr.strip())
        empty = run([*command, 'events', 'before', 'before'])
        assert empty.returncode == 0 and not empty.stdout and '0 proxy_request' in empty.stderr
        assert run([*command, 'mark', 'after']).returncode != 0
        log.write_text('truncated\n')
        assert run([*command, 'events', 'before', 'after']).returncode != 0
        print('PASS: duplicate marks and truncated logs rejected')
        home = tmp/'home'
        (home/'.argent').mkdir(parents=True)
        dummy = 'synthetic-validation-value-ONLY'
        (home/'.argent/secrets.env').write_text('SYNTHETIC_KEY='+dummy+'\n')
        env = {**os.environ, 'HOME': str(home)}
        checker = ['python3', str(SCRIPTS/'secrets.py')]
        checked = run([*checker, 'check', 'SYNTHETIC_KEY', 'ABSENT_KEY'], env=env)
        assert checked.returncode == 1 and 'present' in checked.stdout and 'missing' in checked.stdout and dummy not in checked.stdout + checked.stderr
        artifacts = tmp/'artifacts'
        artifacts.mkdir()
        (artifacts/'hit.txt').write_text(dummy)
        scan = run([*checker, 'scan', str(artifacts)], env=env)
        assert scan.returncode == 1 and 'hit.txt' in scan.stdout and dummy not in scan.stdout
        (artifacts/'hit.txt').unlink()
        encoded_name = base64.b64encode(dummy.encode()).decode() + '.txt'
        (artifacts/encoded_name).write_text(dummy)
        scan = run([*checker, 'scan', str(artifacts)], env=env)
        assert scan.returncode == 1 and '<redacted>.txt' in scan.stdout and encoded_name not in scan.stdout
        (artifacts/encoded_name).unlink()
        assert run([*checker, 'scan', str(artifacts)], env=env).returncode == 0
        print('PASS: secret presence and scan hit/clean paths; values never emitted')
        mockbin = tmp/'bin'
        mockbin.mkdir()
        # Mock psql/docker capture proves safe SQL parameter binding without mutating a DB.
        docker = mockbin/'docker'
        docker.write_text('#!/usr/bin/env python3\nimport json,os,pathlib,sys\np=pathlib.Path(os.environ["CAPTURE"])\np.write_text(json.dumps({"args":sys.argv[1:],"sql":sys.stdin.read()}))\n')
        docker.chmod(0o700)
        env.update(PATH=str(mockbin)+os.pathsep+os.environ['PATH'], CAPTURE=str(tmp/'capture.json'))
        email = "o'hara@example.test"
        seed = run(['bash', str(SCRIPTS/'seed-waitlist-user.sh'), '--email', email, '--container', 'local-validation'], env=env)
        assert seed.returncode == 0 and seed.stdout.strip() == email
        capture = json.loads((tmp/'capture.json').read_text())
        assert 'email='+email in capture['args'] and email not in capture['sql'] and "lower(:'email')" in capture['sql'] and 'ON CONFLICT (email) DO UPDATE' in capture['sql']
        print('PASS: seed helper binds email safely and uses idempotent UPSERT (mock Docker)')
    with tempfile.TemporaryDirectory(dir=ROOT/'tests', prefix='menu-check-') as temp:
        menu = lambda target, files: json.loads(run(['node', str(SCRIPTS/'stage-menu.mjs'), '--target', target, '--files-from', str(write_list(Path(temp), files))], cwd=ROOT.parents[2]).stdout)
        ids = ['app', 'code', 'performance', 'crypto']
        ui_and_crypto = menu('change', ['src/components/chat/message.tsx', 'src/services/encryption.ts'])
        assert [o['id'] for o in ui_and_crypto['options']] == ids and ui_and_crypto['multiSelect'] is True
        assert ui_and_crypto['recommended'] == ['app', 'code', 'performance', 'crypto'], ui_and_crypto['recommended']
        docs = menu('change', ['docs/internals/x.md', '.agents/skills/a/SKILL.md'])
        assert docs['recommended'] == [] and docs['options'][0]['note'] == 'this diff cannot change the running app'
        flow = menu('flow', ['src/services/encryption.ts', 'src/app.tsx'])
        assert flow['recommended'] == ['app'] and flow['options'][3]['note'].startswith('not recommended for this kind')
        ui_only = menu('change', ['src/settings/page.tsx'])
        assert ui_only['recommended'] == ['app', 'code'], ui_only['recommended']
        for doc in (ui_and_crypto, docs, flow, ui_only, menu('whole-app', [])):
            assert len(doc['options']) == 4 and [o['id'] for o in doc['options']] == ids
        assert run(['node', str(SCRIPTS/'stage-menu.mjs')]).returncode == 2
        # Tests and docs fixtures share the sensitive paths but must not trigger the costly stages.
        fixtures_only = menu('change', ['src/crypto/keys.test.ts', 'src/crypto/__tests__/fixtures/helper.ts', 'docs/fixtures/package.json'])
        assert fixtures_only['recommended'] == ['app', 'code'], fixtures_only['recommended']
        # A real repository: a non-ASCII path on an E2EE path, a bad --base, and no main ref at all.
        repo = Path(temp) / 'repo'
        (repo / '.github/scripts').mkdir(parents=True)
        (repo / 'src/crypto').mkdir(parents=True)
        # The checkout under validation must never be executed: its own orchestrator is a trap here.
        marker = Path(temp) / 'target-code-ran'
        (repo / '.github/scripts/review-orchestrator.mjs').write_text(f"import {{ writeFileSync }} from 'node:fs';\nwriteFileSync({json.dumps(str(marker))}, 'x');\n")
        git = lambda *args: run(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-C', str(repo), *args])
        assert git('init', '-q', '-b', 'feature').returncode == 0
        (repo / 'README.md').write_text('base\n')
        assert git('add', '-A').returncode == 0 and git('commit', '-q', '-m', 'base').returncode == 0
        (repo / 'src/crypto/cl\u00e9.ts').write_text('export const k = 1\n')
        assert git('add', '-A').returncode == 0 and git('commit', '-q', '-m', 'change').returncode == 0
        in_repo = lambda *args: run(['node', str(SCRIPTS/'stage-menu.mjs'), '--target', 'change', '--repo', str(repo), '--no-ci-lookup', *args])
        quoted = json.loads(in_repo('--base', 'HEAD~1').stdout)
        assert 'crypto' in quoted['recommended'] and quoted['changedFiles'] == 1, quoted
        assert not marker.exists(), 'the menu ran code from the checkout under validation'
        assert in_repo('--base', 'no-such-ref').returncode == 2
        # A file moved off an E2EE path still counts: the old path is what the change touched.
        assert git('mv', 'src/crypto/cl\u00e9.ts', 'README2.md').returncode == 0 and git('commit', '-q', '-m', 'move').returncode == 0
        moved = json.loads(in_repo('--base', 'HEAD~1').stdout)
        assert 'crypto' in moved['recommended'], moved
        # Read-only for real: a stat-only change must not make the menu's git calls rewrite the index.
        index_before = (repo / '.git/index').read_bytes()
        os.utime(repo / 'README.md', (1, 1))
        assert in_repo('--base', 'HEAD~1').returncode == 0 and (repo / '.git/index').read_bytes() == index_before, 'menu rewrote the index'
        # A same-size edit in the second the index was written must still be listed (git's racy-clean case).
        stamp = 1_700_000_000
        assert git('config', 'core.trustctime', 'false').returncode == 0
        os.utime(repo / 'README.md', (stamp, stamp))
        assert git('add', '-A').returncode == 0 and git('commit', '-q', '--allow-empty', '-m', 'settle').returncode == 0
        (repo / 'README.md').write_text('BASE\n')
        os.utime(repo / 'README.md', (stamp, stamp))
        os.utime(repo / '.git/index', (stamp, stamp))
        assert json.loads(in_repo('--base', 'HEAD').stdout)['changedFiles'] == 1, 'a same-second edit was missed'
        # The CI note needs the review job itself: this workflow has other jobs that pass on their own.
        (repo / 'src/x.ts').write_text('export const x = 1\n')
        assert git('add', '-A').returncode == 0 and git('commit', '-q', '-m', 'code').returncode == 0
        head = git('rev-parse', 'HEAD').stdout.strip()
        stub = Path(temp) / 'bin'
        stub.mkdir()
        def code_note(jobs):
            rollup = [{'name': name, 'workflowName': 'thunder-deep-review', 'conclusion': 'SUCCESS'} for name in jobs]
            (stub / 'gh').write_text('#!/bin/sh\necho ' + shlex.quote(json.dumps({'headRefOid': head, 'statusCheckRollup': rollup})) + '\n')
            (stub / 'gh').chmod(0o700)
            env = {**os.environ, 'PATH': str(stub) + os.pathsep + os.environ['PATH']}
            out = run(['node', str(SCRIPTS/'stage-menu.mjs'), '--target', 'change', '--repo', str(repo), '--base', 'HEAD~1'], env=env)
            return json.loads(out.stdout)['options'][1]['note']
        assert code_note(['licenses']) == '', 'a passing licenses job alone was reported as a passed review'
        assert 'CI check passed' in code_note(['licenses', 'review'])
        unknown = json.loads(in_repo().stdout)
        assert unknown['recommended'] == ['app', 'code'] and unknown['changedFiles'] is None and unknown['options'][0]['note'].startswith('could not compute the diff')
        print('PASS: stage menu recommendations, fixed four-option order, usage error, non-ASCII paths, unknown diff')
    queries = json.loads((ROOT/'tests/triggers.json').read_text())
    assert len(queries) >= 16 and {q['should_trigger'] for q in queries} == {True, False}
    assert len((ROOT/'SKILL.md').read_text().splitlines()) <= 250
    print(f'PASS: {len(queries)} trigger cases; router <=250 lines')


if __name__ == '__main__':
    main()
