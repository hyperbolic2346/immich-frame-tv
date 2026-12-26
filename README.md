# immich-frame-tv

Puts a fresh set of photos from your [Immich](https://immich.app) library on your Samsung Frame TVs every night.

Each night it:

1. Picks 40 photos: some that fit the season, some from around this date in past years, some scenery, and some of the people you have named in Immich.
2. Skips screenshots, dark, blank, small or near-duplicate photos, and anything shown in the last 45 days.
3. Crops them to 4K. Upright photos are paired side by side.
4. Uploads them to the TV's My Photos and removes the ones it uploaded before. Photos it did not add are never touched.
5. Starts the TV's own shuffle, so nothing has to keep running during the day.

There is no web page and no database: it is a small container that runs as a nightly Kubernetes CronJob.

## What you need

- **Immich 3.2.0 or newer.** Name the people you care about in Immich; photos of them are preferred.
- **A Samsung Frame TV.** Tested on a 2022 85-inch model (LS03B). Other years may work but have not been tried. Newer models may ask for a pairing token, which this does not support yet.
- **The TV must see the connection coming from its own network.** Frame TVs refuse other subnets. See [Network](#network).

## Install on Kubernetes

1. In Immich, open **Account Settings > API Keys** and create a key with these permissions: `asset.read`, `asset.download`, `album.read`, `person.read`.

2. Store the key in your cluster. Use the namespace you want the job to run in.

   ```sh
   kubectl create namespace immich-frame-tv
   kubectl -n immich-frame-tv create secret generic immich-frame-tv --from-literal=IMMICH_API_KEY=<your key>
   ```

3. Download [`deploy/kubernetes.yaml`](deploy/kubernetes.yaml) and change `IMMICH_URL`, `TVS` and the time zone (`timeZone` and `TZ`).

   ```sh
   curl -O https://raw.githubusercontent.com/hyperbolic2346/immich-frame-tv/main/deploy/kubernetes.yaml
   kubectl -n immich-frame-tv apply -f kubernetes.yaml
   ```

4. Run it once now, with the TV on, and press **Allow** on the TV when it asks about "FramePhotos".

   ```sh
   kubectl -n immich-frame-tv create job first-run --from=cronjob/immich-frame-tv
   kubectl -n immich-frame-tv logs -f job/first-run
   ```

   If the question timed out before you pressed Allow, delete the job and run it again. A first run takes 10 to 15 minutes.

Using Flux? [This is how the author runs it](https://github.com/hyperbolic2346/blookums/tree/main/kubernetes/apps/media/frame-photos).

### Without Kubernetes

Run the same container from cron, once or several times a night:

```sh
docker run --rm --init -v immich-frame-tv:/state \
  -e TZ=America/New_York -e IMMICH_URL=http://192.168.1.10:2283 \
  -e IMMICH_API_KEY=<your key> -e TVS=living-room=192.168.1.50 \
  ghcr.io/hyperbolic2346/immich-frame-tv:1
```

## Network

The job connects to the TV on TCP port 8002, and on a second port that the TV picks for each upload. The TV drops connections that come from another subnet, which usually includes a pod's address. One of these fixes that:

- **Nodes on the TV's network:** nothing to do if your cluster sends outside traffic from the node's address, which is the usual setup.
- **Nodes on another network:** add a source NAT (masquerade) rule on your router for traffic going to the TV, so it arrives from the router's address on the TV's network. On UniFi this is a NAT rule of type Masquerade with the TV as its destination.

Give the TV a fixed address, because `TVS` refers to it.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `IMMICH_URL` | required | Address of your Immich server |
| `IMMICH_API_KEY` | required | API key. For several people's libraries, set `IMMICH_API_KEY_<NAME>` once per person |
| `TVS` | required | Comma-separated `name=address` pairs, such as `living-room=192.168.1.50,den=192.168.1.51` |
| `TZ` | UTC | Decides when a new day starts |
| `SCREENS` | `40` | New screens each night |
| `KEEP` | `40` | How many of its screens stay on the TV. Higher than `SCREENS` keeps some from earlier nights |
| `MINUTES` | `15` | How long each one is shown. Use a value the TV offers in its own slideshow menu; only 15 has been tested |
| `REPEAT_DAYS` | `45` | Days before a photo may be shown again |
| `VETO_ALBUM` | `Not on TV` | Photos in an album with this name are never used |
| `THEMES_FILE` | built in | Your own [seasonal searches](#seasons) |
| `PAUSE_SECONDS` | `10` | Pause between uploads. Going faster can hang the TV's art service |
| `MAX_TRIES` | `3` | Tries per TV per day |
| `OFFLINE_DAYS` | `7` | Days a TV may be unreachable before that counts as a failure. Until then a TV that is off is skipped |
| `STATE_DIR` | `/state` | Remembers what was shown and what is on each TV. Keep this on a volume |

All TVs get the same photos on the same night. A TV that is off is skipped without failing the run, and gets that night's photos if a later run the same night finds it on.

### Keep a photo off the TV

Put it in an Immich album named **Not on TV**. With several API keys, each person needs the album in their own account.

### Seasons

The built-in searches follow the northern hemisphere and US holidays; they are in [`src/themes.mjs`](src/themes.mjs). To use your own, mount a JSON file with all twelve months and point `THEMES_FILE` at it:

```json
{
  "1": {
    "from": "12-01", "to": "02-28",
    "people": ["family at the beach"],
    "scenery": ["summer sunset", "beach and ocean"]
  }
}
```

`from` and `to` are month-day and apply to every past year. Add `sceneryFrom` and `sceneryTo` to give scenery its own dates.

## When something goes wrong

| Message | What to do |
| --- | --- |
| `the TV refused the connection; it only accepts them from its own network` | See [Network](#network). It can also mean nobody pressed Allow in time |
| `the TV refused this device` | Allow "FramePhotos" in the TV's Device Connection Manager |
| `the art service did not answer` | Restart the TV: hold the power button on the remote until it restarts |
| `the TV is not reachable ...; skipped as off` | Nothing. The TV is off or asleep, and the run carries on without it |
| `the TV is not reachable ... and never has been` | Check the address in `TVS` and that the TV is on. See [Network](#network) |
| `the TV is not reachable ...; last reached ..., more than 7 days ago` | Turn the TV on, or check that its address has not changed. Raise `OFFLINE_DAYS` for a TV that is often off for longer |
| `gave up for today after 3 tries` | It tries again the next night. Look at the earlier runs for the reason |
| `only found N usable photos` | Name more people in Immich, or check that the key has the permissions listed above |

If you delete the volume, the job forgets which photos it added, so you have to remove those from the TV yourself.

## Development

```sh
npm ci
npm test
```

The tests run the whole job against a pretend Immich server and a pretend TV. They need `openssl` and port 8002 on localhost. The container build runs them again with the libraries it ships, which adds HEIC.

To release, push a version tag such as `v1.2.3`. GitHub Actions then tests the image and publishes it for amd64 and arm64.

## License

[MIT](LICENSE). Not affiliated with Samsung or Immich.
