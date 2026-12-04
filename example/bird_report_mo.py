# /// script
# requires-python = ">=3.10"
# dependencies = ["marimo>=0.26.0", "pandas"]
# ///

import marimo

__generated_with = "0.26.0"
app = marimo.App(width="medium")


@app.cell
def _():
    import marimo as mo

    return (mo,)


@app.cell
def _(mo):
    mo.md("""
    # Which birds make the field report?

    On four November mornings, birders counted flocks in a marsh, a meadow, and a woodland.
    Their field log contains 24 sightings across six species. The counts are fictional.

    The bird club’s editor has room for a short report and suggests printing only flocks
    of **ten or more birds**. Move the cutoff from **1** to **10**. Which species would
    a reader of the report miss?
    """)


@app.cell
def _():
    import pandas as pd

    # Counts for each species on November 1–4, in date order.
    _counts = [
        ("Marsh", "Mallard", (12, 8, 15, 9)),
        ("Marsh", "Great blue heron", (2, 1, 3, 2)),
        ("Meadow", "Western meadowlark", (4, 7, 5, 6)),
        ("Meadow", "American goldfinch", (9, 13, 7, 11)),
        ("Woodland", "Downy woodpecker", (2, 3, 1, 2)),
        ("Woodland", "Black-capped chickadee", (6, 8, 5, 7)),
    ]
    sightings = pd.DataFrame(
        [
            (f"Nov {day}", habitat, species, counts[day - 1])
            for day in range(1, 5)
            for habitat, species, counts in _counts
        ],
        columns=["Walk", "Habitat", "Species", "Birds"],
    )
    return (sightings,)


@app.cell
def _(mo, sightings):
    flock_minimum = mo.ui.slider(
        1,
        int(sightings["Birds"].max()),
        value=1,
        show_value=True,
        label="Minimum flock size",
    )
    flock_minimum
    return (flock_minimum,)


@app.cell
def _(flock_minimum, sightings):
    report_sightings = sightings[sightings["Birds"] >= flock_minimum.value]
    return (report_sightings,)


@app.cell
def _(flock_minimum, mo, report_sightings, sightings):
    _included = set(report_sightings["Species"])
    _missing = sorted(set(sightings["Species"]) - _included)
    _coverage = (
        "Every recorded species appears in the report."
        if not _missing
        else f"Missing from the report: {', '.join(_missing)}."
    )
    mo.md(f"""
    ## What makes the cut?

    At a minimum flock size of **{flock_minimum.value}**, the report includes
    **{len(report_sightings)} of {len(sightings)} sightings** and
    **{len(_included)} of {sightings["Species"].nunique()} species**.
    Those flocks account for **{report_sightings["Birds"].sum()} of {sightings["Birds"].sum()} birds counted**.

    {_coverage}
    """)


@app.cell
def _(mo):
    mo.md("""
    ## Check the field notes

    Keep the cutoff at **10**. Choose **Marsh**, then **Mallard**, and select both
    remaining rows. How many mallards did the volunteers count on those two mornings?
    Lower the cutoff to **1** to bring the other two mornings back into view.
    """)


@app.cell
def _(mo, sightings):
    habitat_filter = mo.ui.dropdown(
        ["All habitats", *sorted(sightings["Habitat"].unique())],
        value="All habitats",
        label="Habitat",
    )
    habitat_filter
    return (habitat_filter,)


@app.cell
def _(habitat_filter, mo, sightings):
    habitat_sightings = sightings
    if habitat_filter.value != "All habitats":
        habitat_sightings = sightings[
            sightings["Habitat"] == habitat_filter.value
        ]

    species_filter = mo.ui.dropdown(
        ["All species", *sorted(habitat_sightings["Species"].unique())],
        value="All species",
        label="Species",
    )
    species_filter
    return (species_filter,)


@app.cell
def _(habitat_filter, mo, report_sightings, species_filter):
    _matching = report_sightings
    if habitat_filter.value != "All habitats":
        _matching = _matching[_matching["Habitat"] == habitat_filter.value]
    if species_filter.value != "All species":
        _matching = _matching[_matching["Species"] == species_filter.value]

    sightings_table = mo.ui.table(
        _matching.reset_index(drop=True),
        label=f"Matching sightings: {len(_matching)}",
        selection="multi",
        pagination=True,
        page_size=4,
        show_column_summaries=False,
    )
    sightings_table
    return (sightings_table,)


@app.cell
def _(mo, sightings_table):
    _selected = sightings_table.value
    if sightings_table.data.empty:
        _summary = "No sightings match these filters. Lower the minimum flock size or choose another species."
    elif _selected.empty:
        _summary = "Select sightings in the field notes to total their birds."
    else:
        _names = ", ".join(sorted(_selected["Species"].unique()))
        _summary = (
            f"Selected sightings: **{len(_selected)}** · Total birds: **{_selected['Birds'].sum()}**"
            f"\n\nSpecies observed: {_names}"
        )
    mo.md(_summary)


if __name__ == "__main__":
    app.run()
