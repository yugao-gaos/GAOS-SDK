import copy
import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from gaos_sdk import (
    GAOS_REPLAY_FORMAT_VERSION, GAOS_REPLAY_HOST_CONTROL_FORMAT_VERSION,
    parse_replay_jsonl, serialize_replay_jsonl, validate_replay_artifact,
)

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / 'fixtures/replay/gaos-replay-v1.8-prefix.golden.jsonl'
SCHEMA = json.loads((ROOT / 'schemas/gaos.replay-v1.schema.json').read_text())


def test_native_prefix_roundtrip_and_schema():
    text = FIXTURE.read_text()
    artifact = parse_replay_jsonl(text)
    assert GAOS_REPLAY_FORMAT_VERSION == '1.8'
    assert GAOS_REPLAY_HOST_CONTROL_FORMAT_VERSION == '1.7'
    assert validate_replay_artifact(artifact) == []
    assert serialize_replay_jsonl(artifact) == text
    Draft202012Validator(SCHEMA).validate(artifact)
    assert artifact['header']['levels'][0]['completion'] == {'kind': 'prefix', 'tick': 8, 'cursor': 41}
    assert artifact['records'][-1]['result']['status'] == 'playing'


@pytest.mark.parametrize('case', ['old-version', 'missing-completion', 'terminal', 'missing-records', 'bad-boundary', 'unknown-boundary'])
def test_prefix_wire_contract_rejections_match_schema(case):
    artifact = parse_replay_jsonl(FIXTURE.read_text())
    level = artifact['header']['levels'][0]
    if case == 'old-version':
        artifact['header']['formatVersion'] = '1.7'
    elif case == 'missing-completion':
        del level['completion']
    elif case == 'terminal':
        level['result']['status'] = 'ended'
        level['result']['stars'] = None
    elif case == 'missing-records':
        del artifact['records']
    elif case == 'bad-boundary':
        level['completion']['cursor'] = -1
    else:
        level['completion']['extra'] = True
    assert validate_replay_artifact(artifact)
    assert list(Draft202012Validator(SCHEMA).iter_errors(artifact))


def test_only_final_level_may_close_as_prefix():
    artifact = parse_replay_jsonl(FIXTURE.read_text())
    second = copy.deepcopy(artifact['header']['levels'][0])
    second.update(index=1, id='second')
    artifact['header']['levels'].append(second)
    assert any('prefix must be the final level' in problem for problem in validate_replay_artifact(artifact))


def test_record_cannot_exceed_declared_prefix_boundary():
    artifact = parse_replay_jsonl(FIXTURE.read_text())
    artifact['records'].append({'kind': 'checkpoint', 'n': 3, 'levelIndex': 0, 'tick': 9, 'digest': 0})
    assert any('exceeds prefix completion' in problem for problem in validate_replay_artifact(artifact))


@pytest.mark.parametrize('tick,cursor', [(0, 0), (7, 40)])
def test_header_only_prefix_roundtrip(tick, cursor):
    artifact = parse_replay_jsonl(FIXTURE.read_text())
    artifact['records'] = []
    artifact['actions'] = []
    level = artifact['header']['levels'][0]
    level['level']['initial']['tick'] = tick
    level['level']['initialCursor'] = cursor
    level['completion'] = {'kind': 'prefix', 'tick': tick, 'cursor': cursor}
    level['result'] = {'status': 'playing', 'stars': 1, 'actionsUsed': 0}
    text = serialize_replay_jsonl(artifact)
    assert len(text.strip().splitlines()) == 1
    parsed = parse_replay_jsonl(text)
    assert parsed == artifact
    assert parsed['records'] == []
    assert serialize_replay_jsonl(parsed) == text
    Draft202012Validator(SCHEMA).validate(parsed)


@pytest.mark.parametrize('version', ['1.0', '1.3', '1.7', '1.8'])
def test_historical_header_only_action_stream(version):
    artifact = parse_replay_jsonl(FIXTURE.read_text())
    artifact.pop('records')
    artifact['actions'] = []
    artifact['header']['formatVersion'] = version
    level = artifact['header']['levels'][0]
    level.pop('completion')
    level['result'] = {'status': 'won', 'stars': 1, 'actionsUsed': 0}
    assert parse_replay_jsonl(serialize_replay_jsonl(artifact)) == artifact
