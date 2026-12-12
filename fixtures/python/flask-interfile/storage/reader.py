def read_report(name):
    with open("reports/" + name) as handle:
        return handle.read()
