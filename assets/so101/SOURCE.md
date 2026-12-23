# Source of the vendored SO-101 model

- Upstream repository: https://github.com/google-deepmind/mujoco_menagerie
- Upstream directory: `robotstudio_so101/`
- Upstream commit: `79a68d43c43bf2a2b281495be4c0fe7759506db2`
- Browse: https://github.com/google-deepmind/mujoco_menagerie/tree/79a68d43c43bf2a2b281495be4c0fe7759506db2/robotstudio_so101
- Retrieval date: 2026-12-22 (local date; 2026-12-23 UTC), by a shallow sparse `git fetch --depth 1` of that commit
- License: Apache License 2.0. `LICENSE` is copied unchanged from upstream, and the upstream README says the model is released under the Apache License 2.0. Upstream has no NOTICE file in this directory.

## What was copied

Every file in the table is byte-identical to the upstream git blob at the commit above.
The files were written with `git cat-file -p`, so there was no line-ending conversion. Nothing was edited.

Copied: `so101.xml`, every mesh that `so101.xml` references (18 STL files under `assets/`),
`LICENSE`, `README.md`, `CHANGELOG.md`.

Not copied, because loading the model doesn't need them: `scene.xml`, `scene_box.xml`, `so101.png` (the README
preview image), and the one upstream STL that `so101.xml` does not reference,
`assets/wrist_roll_follower_so101_gripper_v1.stl`. Upstream `assets/` has 19 STL files, and 18 are copied.

## File list

| File | Bytes | Upstream git blob SHA-1 | SHA-256 |
|---|---:|---|---|
| `CHANGELOG.md` | 391 | `d8318d4c49688f8ea714e4dce5349c4958783d0e` | `ac7f6205e40f0fb2bc08ff3ff4c5e5092dacf8d78cb03f024ae9aae33738acc4` |
| `LICENSE` | 11357 | `261eeb9e9f8b2b4b0d119366dda99c6fd7d35c64` | `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4` |
| `README.md` | 1142 | `65129dba053c84d2ad384b1922cea46b119e9036` | `e2344e7c14290bed85c7907247aecb8bf6cb4392e3de0d7c45680efe9bb9b5a9` |
| `assets/base_motor_holder_so101_v1.stl` | 1877084 | `cac2b8dd98d3d8a6dcdf429b36aaa4b576d82041` | `8cd2f241037ea377af1191fffe0dd9d9006beea6dcc48543660ed41647072424` |
| `assets/base_so101_v2.stl` | 471584 | `ed10aa61d1181f8001c908ee5cae5c4f970ba417` | `bb12b7026575e1f70ccc7240051f9d943553bf34e5128537de6cd86fae33924d` |
| `assets/motor_holder_so101_base_v1.stl` | 1129384 | `9eaf67243a5ffc2dacb3fbd026b4c0620adcdd66` | `31242ae6fb59d8b15c66617b88ad8e9bded62d57c35d11c0c43a70d2f4caa95b` |
| `assets/motor_holder_so101_wrist_v1.stl` | 1052184 | `d0aa18b15a9cd63f41fa4d48e82df7a3b618c75d` | `887f92e6013cb64ea3a1ab8675e92da1e0beacfd5e001f972523540545e08011` |
| `assets/moving_jaw_so101_gripper_part0_v1.stl` | 50684 | `d8dd83494b31952e2f52432bc9624e74bd241030` | `3a92e115d1934d4c45cff808c4eff2ea10361a137a7f89940033a1f8a821b88c` |
| `assets/moving_jaw_so101_gripper_part1_v1.stl` | 342684 | `ed758675140114dbab751f93ea7d40b8d27e4594` | `d10f6c671d26f62988ec95efee9370a0657b5833b3c5f8aad59fd69a87ef2aee` |
| `assets/moving_jaw_so101_gripper_v1.stl` | 690384 | `f5bd23f855f0d90f73d00abef90576d0c7120719` | `e8a5dc040b98e27453a5b74f9087d1dbca14589cf9a17c4de7868d5ab98413cd` |
| `assets/moving_jaw_so101_v1.stl` | 1413584 | `7e8736686592072cf34c7f6e2e6e88f8a3ba60bb` | `785a9dded2f474bc1d869e0d3dae398a3dcd9c0c345640040472210d2861fa9d` |
| `assets/rotation_pitch_so101_v1.stl` | 883684 | `5c05dee570623f62c4ab7597d76c7bdea20eacea` | `9be900cc2a2bf718102841ef82ef8d2873842427648092c8ed2ca1e2ef4ffa34` |
| `assets/sts3215_03a_no_horn_v1.stl` | 865884 | `2a89597702f5ec6849b6b1b894c867b35b98ca42` | `75ef3781b752e4065891aea855e34dc161a38a549549cd0970cedd07eae6f887` |
| `assets/sts3215_03a_v1.stl` | 954084 | `fe05403dbfac7a26822b8c8cd0fc3d5288a69fc8` | `a37c871fb502483ab96c256baf457d36f2e97afc9205313d9c5ab275ef941cd0` |
| `assets/under_arm_so101_v1.stl` | 1975884 | `480e0583c8bb27ff9affefbebee72b784fb054c8` | `d01d1f2de365651dcad9d6669e94ff87ff7652b5bb2d10752a66a456a86dbc71` |
| `assets/upper_arm_so101_v1.stl` | 1303484 | `9c0f9b275a51f720476e529c92193f4f69d4784c` | `475056e03a17e71919b82fd88ab9a0b898ab50164f2a7943652a6b2941bb2d4f` |
| `assets/waveshare_mounting_plate_so101_v2.stl` | 62784 | `4dba1f22b01ab9afef2466872fcb3e1efca89e38` | `e197e24005a07d01bbc06a8c42311664eaeda415bf859f68fa247884d0f1a6e9` |
| `assets/wrist_roll_follower_so101_camera_mount.stl` | 122884 | `dfe1ecc5e11eb79280c032148ad6ba68a21c431e` | `58c457b33a26d9c9bb337aa351173e7123f84719a93f486541adef6eba57ae21` |
| `assets/wrist_roll_follower_so101_gripper_part0_v1.stl` | 73784 | `7a6bdae516080bd381758fb87cfa48beab3c96b9` | `370eb470a6ab48b08febcaeb5274d2bcc91246692532ce12c795fb82977def72` |
| `assets/wrist_roll_follower_so101_v1.stl` | 1439884 | `123ce374ad3efc240e4d7022f31314e59fe4b0c0` | `4b17b410a12d64ec39554abc3e8054d8a97384b2dc4a8d95a5ecb2a93670f5f4` |
| `assets/wrist_roll_pitch_so101_v2.stl` | 2699784 | `ac5172a35e6da3e9fdea21e25803f23cc61e31f1` | `6c7ec5525b4d8b9e397a30ab4bb0037156a5d5f38a4adf2c7d943d6c56eda5ae` |
| `so101.xml` | 17206 | `38bd905c819c8c6d755fecb6394d166944262cce` | `982c02c027ec0c62d3459d0a6eb00dfb7dc13a451992e72ce99addc71f209805` |
| **Total (22 files)** | 17439808 | | |

Mesh subtotal (18 STL files): 17409712 bytes.
