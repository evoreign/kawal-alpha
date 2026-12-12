# Tests for bugs.yaml (`opengrep scan --test`). Not compiled or run.


# ruleid: python.bug.mutable-default-argument
def add_item(item, items=[]):
    items.append(item)
    return items


# ruleid: python.bug.mutable-default-argument
def merge(extra, base={}):
    base.update(extra)
    return base


# ruleid: python.bug.mutable-default-argument
async def collect(value, seen=set()):
    seen.add(value)
    return seen


# ok: python.bug.mutable-default-argument
def add_item_safely(item, items=None):
    if items is None:
        items = []
    items.append(item)
    return items


# ok: python.bug.mutable-default-argument
def with_defaults(name="x", retries=3, flags=(), limit=None):
    return name, retries, flags, limit


def asserts(items, count):
    # ruleid: python.bug.assert-on-tuple
    assert (len(items) == count, "wrong number of items")
    # ok: python.bug.assert-on-tuple
    assert len(items) == count, "wrong number of items"
    # ok: python.bug.assert-on-tuple
    assert (len(items) == count), "wrong number of items"


def identity(name, count, other):
    # ruleid: python.bug.is-with-literal
    if name is "admin":
        return 1
    # ruleid: python.bug.is-with-literal
    if name is not "guest":
        return 2
    # ruleid: python.bug.is-with-literal
    if count is 0:
        return 3
    # ok: python.bug.is-with-literal
    if name == "admin":
        return 4
    # ok: python.bug.is-with-literal
    if other is None:
        return 5
    # ok: python.bug.is-with-literal
    return name is other
