use base::{Error, Result, utf16_len};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// `WorkspaceAppearance` in `packages/shared`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Appearance {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub look: Option<Look>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hue: Option<Hue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// Absent: leave it as it is. `Some(None)`, sent as `null`: remove it.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "mentioned")]
    pub image: Option<Option<Image>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Look {
    Letters,
    Emoji,
    Icon,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Hue {
    Ocean,
    Pine,
    Plum,
    Rust,
    Steel,
    Rose,
}

/// An 80 × 80 PNG of at most 36 KiB as a data URL, which is what the clients
/// make of any picture before they send it.
#[derive(Clone, PartialEq, Eq)]
pub struct Image(Vec<u8>);

const PREFIX: &str = "data:image/png;base64,";
const LONGEST_URL: usize = 36 * 1024;
const SIZE: u32 = 80;

fn mentioned<'de, D: Deserializer<'de>>(de: D) -> Result<Option<Option<Image>>, D::Error> {
    Option::deserialize(de).map(Some)
}

impl Appearance {
    pub(crate) fn check(&self) -> Result<()> {
        let long = |text: &Option<String>| text.as_ref().is_some_and(|text| utf16_len(text) > 64);
        if long(&self.emoji) || long(&self.icon) {
            return Err(Error::invalid("That project appearance is not supported.")
                .code("invalid-appearance"));
        }
        Ok(())
    }
    pub(crate) fn is_plain(&self) -> bool {
        *self == Self::default()
    }
    /// Without the image, which has a column of its own.
    pub(super) fn to_stored(&self) -> Result<String> {
        Ok(serde_json::to_string(&Self { image: None, ..self.clone() })?)
    }
    pub(super) fn stored(json: Option<&str>, image: Option<Vec<u8>>) -> Self {
        let look = json.and_then(|json| serde_json::from_str(json).ok()).unwrap_or_default();
        Self { image: image.map(|bytes| Some(Image(bytes))), ..look }
    }
}

impl Image {
    pub fn from_data_url(url: &str) -> Result<Self> {
        let refused =
            || Error::invalid("Choose a PNG image of 80 by 80 pixels.").code("invalid-image");
        if url.len() > LONGEST_URL {
            return Err(refused());
        }
        let bytes = url.strip_prefix(PREFIX).and_then(|text| STANDARD.decode(text).ok());
        bytes.filter(|bytes| is_png(bytes)).map(Self).ok_or_else(refused)
    }
    pub fn data_url(&self) -> String {
        format!("{PREFIX}{}", STANDARD.encode(&self.0))
    }
    pub(crate) fn bytes(&self) -> &[u8] {
        &self.0
    }
}

/// The right size, and nothing but well-formed chunks from the first to the last.
fn is_png(bytes: &[u8]) -> bool {
    let Some(mut rest) = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n") else { return false };
    let mut first = true;
    loop {
        let Some((head, body)) = rest.split_first_chunk::<8>() else { return false };
        let (length, kind) = head.split_at(4);
        let length = u32::from_be_bytes([length[0], length[1], length[2], length[3]]) as usize;
        let Some(data) = body.get(..length) else { return false };
        if first {
            let size = [SIZE.to_be_bytes(), SIZE.to_be_bytes()].concat();
            if kind != b"IHDR" || !data.starts_with(&size) {
                return false;
            }
        }
        first = false;
        // Every chunk ends with a checksum.
        let Some(after) = body.get(length + 4..) else { return false };
        if kind == b"IEND" {
            return after.is_empty();
        }
        rest = after;
    }
}

impl std::fmt::Debug for Image {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Image({} bytes)", self.0.len())
    }
}
impl Serialize for Image {
    fn serialize<S: Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        ser.serialize_str(&self.data_url())
    }
}
impl<'de> Deserialize<'de> for Image {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        let url = String::deserialize(de)?;
        Self::from_data_url(&url).map_err(serde::de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32) -> Vec<u8> {
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        let header = [&width.to_be_bytes()[..], &80u32.to_be_bytes(), &[8, 6, 0, 0, 0]].concat();
        for (kind, data) in [(b"IHDR", header.as_slice()), (b"IDAT", b"xyz"), (b"IEND", b"")] {
            bytes.extend((data.len() as u32).to_be_bytes());
            bytes.extend([kind.as_slice(), data, &[0; 4]].concat());
        }
        bytes
    }

    #[test]
    fn accepts_only_whole_images_of_the_agreed_size() {
        let url = |bytes: &[u8]| format!("{PREFIX}{}", STANDARD.encode(bytes));
        let good = Image::from_data_url(&url(&png(80))).unwrap();
        // The start every client checks for.
        assert!(
            good.data_url().starts_with("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAFAAAABQ")
        );
        let whole = png(80);
        let extra = [whole.as_slice(), b"<script>"].concat();
        for bad in [&png(81), &whole[..40], &extra, b"GIF89a".as_slice()] {
            assert!(Image::from_data_url(&url(bad)).is_err());
        }
        assert!(Image::from_data_url("data:image/svg+xml;base64,AAAA").is_err());
    }

    #[test]
    fn tells_an_absent_image_from_a_removed_one() {
        let read = |json| serde_json::from_str::<Appearance>(json).unwrap();
        assert_eq!(read("{}").image, None);
        assert_eq!(read(r#"{"image":null}"#).image, Some(None));
        assert!(serde_json::from_str::<Appearance>(r#"{"hue":"pink"}"#).is_err());
        assert_eq!(serde_json::to_string(&read(r#"{"hue":"rose"}"#)).unwrap(), r#"{"hue":"rose"}"#);
    }
}
