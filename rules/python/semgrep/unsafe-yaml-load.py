# Tests for unsafe-yaml-load.yaml (`opengrep scan --test`). Not run.
import yaml


def load(data):
    # ruleid: python.deserialization.unsafe-yaml-load
    yaml.load(data, Loader=yaml.Loader)
    # ruleid: python.deserialization.unsafe-yaml-load
    yaml.unsafe_load(data)
    # ok: python.deserialization.unsafe-yaml-load
    yaml.safe_load(data)
    # ok: python.deserialization.unsafe-yaml-load
    yaml.load(data, Loader=yaml.SafeLoader)
