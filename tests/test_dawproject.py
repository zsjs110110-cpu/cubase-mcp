from __future__ import annotations

import zipfile
from cubase_mcp.domain.dawproject import parse_dawproject


def test_parse_dawproject_minimal(tmp_path):
    xml = """<?xml version="1.0" encoding="UTF-8"?>
<Project version="1.0">
  <Application name="Cubase LE" version="16.0.10" />
  <Transport><Tempo unit="bpm" value="120" /><TimeSignature numerator="4" denominator="4" /></Transport>
  <Structure>
    <Track contentType="audio" id="t1" name="01_Vocal">
      <Channel id="c1" name="01_Vocal">
        <Mute value="false" id="m1"/>
        <Pan value="0.5" id="p1"/>
        <Volume value="1.04472" unit="linear" id="v1"/>
        <Devices>
          <Equalizer deviceName="EQ" id="eq1">
            <Band type="bell" order="2">
              <Freq value="610" /><Gain value="0.7" /><Q value="0.8" /><Enabled value="true" />
            </Band>
            <Enabled value="true" />
          </Equalizer>
        </Devices>
      </Channel>
    </Track>
  </Structure>
  <Arrangement>
    <Lanes timeUnit="seconds">
      <Lanes track="t1">
        <Points unit="linear" id="pts1">
          <Target parameter="v1" />
          <RealPoint time="0.5" value="1.013911" interpolation="linear" />
          <RealPoint time="43.0" value="1.04472" interpolation="linear" />
        </Points>
      </Lanes>
    </Lanes>
  </Arrangement>
</Project>
"""
    dp = tmp_path / "mini.dawproject"
    with zipfile.ZipFile(dp, "w") as z:
        z.writestr("project.xml", xml)

    res = parse_dawproject(dp)
    assert res["track_count"] == 1
    tr = res["tracks"][0]
    assert tr["name"] == "01_Vocal"
    assert abs(tr["volume_db"] - 0.38) < 0.01
    assert tr["channel_eq"][0]["freq_hz"] == 610.0
    assert tr["channel_eq"][0]["enabled"] is True
    assert len(tr["volume_automation"]) == 2
    assert tr["volume_automation"][1]["time_sec"] == 43.0
    assert abs(tr["volume_automation"][1]["value_db"] - 0.38) < 0.01
