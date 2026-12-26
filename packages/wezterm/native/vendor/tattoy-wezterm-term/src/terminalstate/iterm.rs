use std::convert::TryFrom;
use crate::terminalstate::image::*;
use crate::TerminalState;
use ::image::imageops::FilterType;
use ::image::ImageFormat;
use log::error;
use wezterm_cell::image::ImageDataType;
use wezterm_escape_parser::osc::ITermFileData;

impl TerminalState {
    pub(crate) fn set_image(&mut self, image: ITermFileData) {
        if !image.inline {
            if let Some(handler) = &self.download_handler {
                handler.save_to_downloads(image.name, image.data);
            } else {
                error!(
                    "Ignoring file download request name={:?} size={}",
                    image.name,
                    image.data.len()
                );
            }
            return;
        }

        let info = match dimensions(&image.data) {
            Ok(dims) => dims,
            Err(e) => {
                error!(
                    "Unable to decode image: {}: size={} {:?}",
                    e,
                    image.data.len(),
                    image
                );
                return;
            }
        };

        if let Err(err) = check_image_dimensions(info.width, info.height) {
            log::error!("{err:#}, {info:#?}");
            return;
        }

        if self.pixel_width == 0 || self.pixel_height == 0 {
            error!(
                "my pixel dimensions are wacky! {}x{}",
                self.pixel_width, self.pixel_height
            );
            return;
        }

        // Figure out the dimensions.
        let physical_cols = self.screen().physical_cols;
        let physical_rows = self.screen().physical_rows;
        let cell_pixel_width = self.pixel_width / physical_cols;
        let cell_pixel_height = self.pixel_height / physical_rows;

        let width = image.width.to_pixels(cell_pixel_width, physical_cols);
        let height = image.height.to_pixels(cell_pixel_height, physical_rows);

        // Compute any Automatic dimensions
        let aspect = info.width as f32 / info.height as f32;

        let (width, height) = match (width, height) {
            (None, None) => {
                // Take the image's native size
                let width = info.width as usize;
                let height = info.height as usize;
                // but ensure that it fits
                if width > self.pixel_width || height > self.pixel_height {
                    // In whole numbers: with fractions both ways of fitting can miss by a rounding.
                    if width * self.pixel_height >= height * self.pixel_width {
                        (self.pixel_width, (height * self.pixel_width / width).max(1))
                    } else {
                        ((width * self.pixel_height / height).max(1), self.pixel_height)
                    }
                } else {
                    (width, height)
                }
            }
            (Some(w), None) => {
                let h = w as f32 / aspect;
                (w, h as usize)
            }
            (None, Some(h)) => {
                let w = h as f32 * aspect;
                (w as usize, h)
            }
            (Some(w), Some(_)) if image.preserve_aspect_ratio => {
                let h = w as f32 / aspect;
                (w, h as usize)
            }
            (Some(w), Some(h)) => (w, h),
        };

        // The program names this size: it can ask for far more than the picture itself has.
        let (image_width, image_height) = (
            u32::try_from(width).unwrap_or(u32::MAX),
            u32::try_from(height).unwrap_or(u32::MAX),
        );
        if let Err(err) = check_image_dimensions(image_width, image_height) {
            log::error!("{err:#}");
            return;
        }

        let downscaled = (width < info.width as usize) || (height < info.height as usize);
        let data = match (downscaled, info.format) {
            (true, ImageFormat::Gif)
            | (true, ImageFormat::Png)
            | (true, ImageFormat::WebP)
            | (false, _) => {
                // Don't resample things that might be animations,
                // or things that don't need resampling
                ImageDataType::EncodedFile(image.data)
            }
            (true, _) => match ::image::load_from_memory(&image.data) {
                Ok(im) => {
                    let im = im.resize_exact(image_width, image_height, FilterType::CatmullRom);
                    let data = im.into_rgba8().into_vec();
                    ImageDataType::new_single_frame(image_width, image_height, data)
                }
                Err(_) => ImageDataType::EncodedFile(image.data),
            },
        };

        let image_data = match self.raw_image_to_image_data(data) {
            Ok(d) => d,
            Err(err) => {
                log::error!("error processing image data: {err:#}");
                return;
            }
        };

        if let Err(err) = self.assign_image_to_cells(ImageAttachParams {
            image_width,
            image_height,
            source_width: None,
            source_height: None,
            source_origin_x: 0,
            source_origin_y: 0,
            cell_padding_left: 0,
            cell_padding_top: 0,
            z_index: 0,
            columns: None,
            rows: None,
            data: image_data,
            style: ImageAttachStyle::Iterm,
            image_id: None,
            placement_id: None,
            do_not_move_cursor: image.do_not_move_cursor,
        }) {
            log::error!("set iterm2 image: {:#}", err);
        }
    }
}
