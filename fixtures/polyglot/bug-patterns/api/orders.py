# Order handling for the shop API. Written for Kawal's tests: it holds seeded correctness bugs and
# safe look-alikes (see ../README.md). Never run, install, or "fix" it.


def add_line(order, line, lines=[]):
    lines.append(line)
    order["lines"] = lines
    return order


def add_line_safely(order, line, lines=None):
    if lines is None:
        lines = []
    lines.append(line)
    order["lines"] = lines
    return order


def check_total(order, expected):
    assert (order["total"] == expected, "the order total is wrong")


def check_total_safely(order, expected):
    assert order["total"] == expected, "the order total is wrong"


def is_admin(role):
    if role is "admin":
        return True
    return False


def is_admin_safely(role):
    if role == "admin":
        return True
    return False
